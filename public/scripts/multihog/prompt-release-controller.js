import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { inspectPromptRelease, commitPromptRelease, resetPromptDefaults } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { PROMPT_DEFAULTS_CATEGORIES } from '../extensions/multihog/src/state/factory-and-diff.js';

const DEFINITIVE_REJECTIONS = new Set(['GENERATION_IN_PROGRESS', 'COMPANION_IN_PROGRESS', 'CAMPAIGN_REQUIRED', 'REVISION_CONFLICT']);
const CAMPAIGN_CATEGORIES = new Set(['sysprompt', 'tracker']);

function verify(view, chatId) {
    if (view?.chatId !== chatId || typeof view.release?.fingerprint !== 'string' || !view.release.fingerprint
        || typeof view.release.version !== 'string' || !Array.isArray(view.changedCategories)
        || view.changedCategories.some(category => !PROMPT_DEFAULTS_CATEGORIES.includes(category))
        || !Number.isSafeInteger(view.expectedRevisions?.['global-config'])
        || (chatId && ['campaign-config', 'scheduler', 'tracker'].some(key => !Number.isSafeInteger(view.expectedRevisions[key])))) throw new Error('Invalid prompt-release inspection.');
    return structuredClone(view);
}

/** Manual reset has the same captured contract, but never acknowledges a release. */
export function createPromptResetController({ identity = getChatIdentity, signal = getChatViewSignal, inspect = inspectPromptRelease,
    commit = resetPromptDefaults, mutationId = generateUuid } = {}) {
    const target = identity(), chatId = target.state === 'loaded' ? target.chatId : '', fence = signal();
    const isCurrent = () => !fence.aborted && (identity().state === 'loaded' ? identity().chatId : '') === chatId;
    let pending, running, activePreset;
    async function reset(preset) {
        if (!['core', 'stock', 'agent', 'all'].includes(preset)) throw new Error('Unknown prompt reset preset.');
        if (!chatId && preset !== 'agent') throw new Error('Load a campaign before resetting its prompts.');
        if (!isCurrent()) throw new Error('Reopen prompt reset in the original campaign.');
        if (pending && pending.preset !== preset) throw new Error('Resolve the pending prompt reset first.');
        if (running) { if (activePreset !== preset) throw new Error('Resolve the running prompt reset first.'); return running; }
        activePreset = preset;
        running = (async () => {
            if (!pending) {
                const view = verify(await inspect({ chatId }), chatId); if (!isCurrent()) return { detached: true };
                pending = { chatId, expectedChatRevision: view.chatRevision, expectedRevisions: view.expectedRevisions,
                    fingerprint: view.release.fingerprint, mutationId: mutationId(), preset };
            }
            const result = await commit(structuredClone(pending));
            if (!isCurrent() || result?.detached) return { detached: true };
            if (result?.ok !== true || result.chatId !== chatId || result.mutationId !== pending.mutationId || result.preset !== preset
                || result.release?.fingerprint !== pending.fingerprint
                || Object.entries(pending.expectedRevisions).some(([key, revision]) => !Number.isSafeInteger(result.revisions?.[key]) || result.revisions[key] < revision)) throw new Error('Invalid prompt reset acknowledgement.');
            pending = null; return result;
        })().catch(error => {
            if (DEFINITIVE_REJECTIONS.has(error?.code)) pending = null;
            throw error;
        }).finally(() => { running = null; activePreset = null; });
        return running;
    }
    return { reset, isCurrent, get pending() { return Boolean(pending); } };
}
/** One captured review and exact retry envelope; no mutable settings or optimistic UI. */
export function createPromptReleaseController({ identity = getChatIdentity, signal = getChatViewSignal, inspect = inspectPromptRelease,
    commit = commitPromptRelease, choose, saveCartridge, onSaved = () => {}, onPending = () => {}, mutationId = generateUuid } = {}) {
    let pending, running;
    async function execute({ startup = false } = {}) {
        if (running) return running;
        const target = identity(), chatId = target.state === 'loaded' ? target.chatId : '', fence = signal();
        // A review opened without a campaign is account-wide. Startup can invalidate or replace
        // the chat view while the dialog is open, even if no campaign was ever selected.
        const current = () => !chatId || (!fence.aborted && identity().state === 'loaded' && identity().chatId === chatId);
        running = (async () => {
            if (pending && !pending.current()) throw new Error('Reload the original prompt-release context before retrying.');
            if (!pending) {
                let view = verify(await inspect({ chatId }), chatId); if (!current()) return { detached: true };
                const changed = view.acknowledgedFingerprint && view.acknowledgedFingerprint !== view.release.fingerprint;
                onPending(Boolean(changed));
                if (startup && view.acknowledgedVersion === view.release.version && view.acknowledgedFingerprint === view.release.fingerprint) return { ok: true, changed: false };
                let selection = { categories: [] };
                if (changed) {
                    // Startup can run before a campaign is available. Keep the review action visible
                    // so the user can apply the release to a loaded campaign with captured revisions.
                    if (startup && !chatId && (view.autoUpdate || view.changedCategories.some(category => CAMPAIGN_CATEGORIES.has(category)))) {
                        return { campaignRequired: true };
                    }
                    selection = view.autoUpdate ? { categories: [...PROMPT_DEFAULTS_CATEGORIES] } : await choose(structuredClone(view));
                    if (!selection) return { cancelled: true };
                    if (!chatId && (selection.saveCartridge
                        || (Array.isArray(selection.categories) && selection.categories.some(category => CAMPAIGN_CATEGORIES.has(category))))) {
                        return { campaignRequired: true };
                    }
                    if (selection.saveCartridge) {
                        if (!current()) return { detached: true };
                        if (!await saveCartridge(view.release.version) || !current()) return { cancelled: true };
                        view = verify(await inspect({ chatId }), chatId); if (!current()) return { detached: true };
                        selection.categories = [...PROMPT_DEFAULTS_CATEGORIES];
                    }
                }
                if (!Array.isArray(selection.categories) || new Set(selection.categories).size !== selection.categories.length
                    || selection.categories.some(category => !PROMPT_DEFAULTS_CATEGORIES.includes(category))) throw new Error('Select valid prompt categories.');
                const requestChatId = selection.categories.length ? chatId : '';
                if (requestChatId && !current()) return { detached: true };
                pending = {
                    current: requestChatId ? current : () => true,
                    reviewed: Boolean(changed && !view.autoUpdate),
                    request: {
                        chatId: requestChatId,
                        expectedChatRevision: requestChatId ? view.chatRevision : null,
                        expectedRevisions: requestChatId ? view.expectedRevisions : { 'global-config': view.expectedRevisions['global-config'] },
                        fingerprint: view.release.fingerprint, mutationId: mutationId(), categories: [...selection.categories],
                        ...(selection.autoUpdate === undefined ? {} : { autoUpdate: selection.autoUpdate }),
                    },
                };
            }
            const result = await commit(structuredClone(pending.request));
            if (!pending.current() || result?.detached) return { detached: true };
            const input = pending.request;
            if (result?.ok !== true || result.chatId !== input.chatId || result.mutationId !== input.mutationId
                || result.release?.fingerprint !== input.fingerprint || JSON.stringify(result.categories) !== JSON.stringify(input.categories)
                || Object.entries(input.expectedRevisions).some(([key, revision]) => !Number.isSafeInteger(result.revisions?.[key]) || result.revisions[key] < revision)
                || (input.autoUpdate !== undefined && result.autoUpdate !== input.autoUpdate)) throw new Error('Invalid prompt-release acknowledgement.');
            const { reviewed } = pending;
            pending = null; onPending(false); await onSaved(result, { startup, reviewed }); return result;
        })().catch(error => {
            if (DEFINITIVE_REJECTIONS.has(error?.code)) pending = null;
            throw error;
        }).finally(() => { running = null; });
        return running;
    }
    return { startup: () => execute({ startup: true }), review: () => execute(), get pending() { return Boolean(pending); } };
}

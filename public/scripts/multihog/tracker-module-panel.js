import { generateUuid } from './uuid.js';
import { appStateClient } from '../app-state-client.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitTrackerModuleValue } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { validateTrackerModuleOperation } from './tracker-module-panel-contract.js';

function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
export async function createTrackerModulePanel({ read = readStateComponent, flush = flushStateSaves,
    capture = captureUtilityEditorContext, assert = assertUtilityEditorContext, write = commitTrackerModuleValue,
    identity = getChatIdentity, signal = getChatViewSignal(), mutationId = generateUuid, inspect = async chatId => {
        const response = await appStateClient.post('/api/multihog/tracker/modules/inspect', { chatId });
        const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Modules could not be inspected.'); return result;
    } } = {}) {
    await flush(); if (signal.aborted) throw new Error('The module panel campaign changed.');
    const context = capture({ read, identity, globalFields: [] }); context.viewSignal = signal;
    if (!context.chat) throw new Error('Load a campaign before editing its modules.');
    context.schedulerView = read('scheduler', { chatId: context.chat.chatId, fields: [] });
    const isCampaignCurrent = () => {
        const chat = identity();
        return !signal.aborted && chat.state === 'loaded' && chat.chatId === context.chat.chatId;
    };
    const assertCurrent = () => {
        if (!isCampaignCurrent()) throw new Error('The module panel campaign changed.');
        assert(context, { read, identity }); const scheduler = read('scheduler', { chatId: context.chat.chatId, fields: [] });
        if (scheduler.scopeId !== context.chat.chatId || scheduler.revision !== context.schedulerView.revision) throw new Error('The module panel calendar changed. Reopen it.');
    };
    const view = await inspect(context.chat.chatId); assertCurrent();
    if (!view.settings || ['customFields', 'gameSystems', 'displayGroups', 'blockOrder', 'fullOrder'].some(key => !Array.isArray(view.settings[key]))
        || !view.settings.modules || typeof view.settings.modules !== 'object' || Array.isArray(view.settings.modules)
        || view.chatId !== context.chat.chatId || view.chatRevision !== context.chat.revision
        || Object.entries({ 'global-config': context.globalView.revision, 'campaign-config': context.campaignView.revision, scheduler: context.schedulerView.revision }).some(([key, revision]) => view.revisions?.[key] !== revision)) {
        throw new Error('The inspected module panel changed. Reopen it.');
    }
    let pending, running = false, completed = false;
    return { settings: freeze(structuredClone(view.settings)), isCurrent() { try { assertCurrent(); return true; } catch { return false; } },
        async openEditor(open) {
            if (!isCampaignCurrent()) return;
            await flush();
            // Opening a fresh editor only requires the originating chat view. The editor captures its own save revisions.
            if (isCampaignCurrent()) open();
        },
        async submit(operation) {
            assertCurrent(); if (running || completed) throw new Error('The module panel action is no longer writable.');
            validateTrackerModuleOperation(operation); const fingerprint = JSON.stringify(operation);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original pending module action or reload.');
            pending ||= { operation: structuredClone(operation), fingerprint, mutationId: mutationId() };
            running = true;
            try { const result = await write(pending.operation, { context, mutationId: pending.mutationId }); completed = true;
                return { ...result, detached: result.detached || signal.aborted }; }
            finally { running = false; }
        },
    };
}

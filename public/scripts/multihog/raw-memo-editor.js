import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { reconcileTrackerMemo } from '../extensions/multihog/memo-processor.js';

/** One bounded draft, one inspected tracker revision, no mutable settings projection. */
export function createRawMemoEditor({ identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    commit = commitCampaignValues, register = registerStateSaveDrain, mutationId = generateUuid,
    onSaved = () => {}, onError = () => {} } = {}) {
    const { state, chatId } = identity();
    const target = { state, chatId }, fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded memo campaign is required.');
    let view, policy, staged = null, pending = null, running = null, timer = null, unregister = null;
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('The memo campaign changed. Reload before editing.'), { code: 'CHAT_CHANGED' }); };
    function inspect() {
        view = read('tracker', { chatId: target.chatId, fields: ['currentMemo', 'quests'] });
        const config = read('campaign-config', { chatId: target.chatId, fields: ['syspromptModules'] });
        if (view.scopeId !== target.chatId || config.scopeId !== target.chatId) throw new Error('The memo campaign is not loaded.');
        view = structuredClone(view);
        policy = { questsFrustration: Boolean(config.value.syspromptModules?.questsFrustration) };
    }
    const cancelTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    function onAbort() { cancelTimer(); staged = null; unregister?.(); unregister = null; }
    async function flush() {
        cancelTimer();
        if (running) return running;
        running = (async () => {
            while (pending || staged !== null) {
                assertCurrent();
                if (!pending) {
                    const source = staged; staged = null;
                    const result = reconcileTrackerMemo(source, view.value.quests || [], policy);
                    pending = { source, values: { currentMemo: result.memo, quests: result.quests },
                        options: { chatId: target.chatId, component: 'tracker', expectedRevision: view.revision, mutationId: mutationId() } };
                }
                const result = await commit(pending.values, pending.options);
                assertCurrent();
                if (result?.scopeId !== target.chatId || result.component !== 'tracker'
                    || !Number.isSafeInteger(result.revision) || result.revision < view.revision || result.revision > view.revision + 1
                    || result.value?.currentMemo !== pending.values.currentMemo || !Array.isArray(result.value?.quests)
                    || result.value.quests.length !== pending.values.quests.length
                    || result.value.quests.some((quest, index) => quest?.id !== pending.values.quests[index].id
                        || quest.status !== pending.values.quests[index].status)) {
                    throw new Error('Invalid memo acknowledgement. Reload before editing.');
                }
                const source = pending.source;
                view = structuredClone(result); pending = null;
                onSaved({ memo: view.value.currentMemo, source });
            }
            cancelTimer(); unregister?.(); unregister = null; fence.removeEventListener('abort', onAbort);
        })().catch(error => { if (isCurrent()) onError(error); throw error; }).finally(() => { running = null; });
        return running;
    }
    return { isCurrent, flush, get hasPending() { return Boolean(pending || staged !== null || running); },
        stage(text, delay = 600) {
            assertCurrent();
            if (typeof text !== 'string' || text.length > 8 * 1024 * 1024) throw new TypeError('A bounded memo string is required.');
            if (!pending && !running && staged === null) inspect();
            staged = text;
            if (!unregister) { unregister = register(flush); fence.addEventListener('abort', onAbort, { once: true }); }
            cancelTimer();
            if (delay > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, delay);
        },
    };
}

/** The reusable raw textarea creates a new owner only after navigation has drained the old one. */
const bindings = new WeakMap();
export function renderCommittedMemo(textarea, text) {
    const editor = bindings.get(textarea)?.editor();
    if (!editor?.isCurrent() || !editor.hasPending) textarea.value = text;
}

export function bindRawMemoEditor(textarea, { editable, preview, saved, report, createEditor = createRawMemoEditor } = {}) {
    let editor;
    const previous = bindings.get(textarea);
    if (previous) textarea.removeEventListener('input', previous.listener);
    const listener = () => {
        if (!editable()) return;
        try {
            if (!editor?.isCurrent()) editor = createEditor({ onError: report, onSaved: result => {
                if (textarea.value === result.source) textarea.value = result.memo;
                saved?.(result);
            } });
            editor.stage(textarea.value, 600);
            preview?.(textarea.value);
        } catch (error) { report?.(error); }
    };
    textarea.addEventListener('input', listener);
    bindings.set(textarea, { editor: () => editor, listener });
    return { async flush() { if (editor?.isCurrent()) await editor.flush(); } };
}

import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues, commitGlobalValues, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** Shared queue mechanics; each feature supplies its exact fields, validation and acknowledgement policy. */
export function createOwnedPreferenceEditor(component, { label, fields, valid, validGroup = () => true, matches = Object.is }, {
    identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    campaign = commitCampaignValues, global = commitGlobalValues, register = registerStateSaveDrain,
    mutationId = generateUuid, onSaved = () => {}, onError = () => {},
} = {}) {
    if (!fields[component]) throw new TypeError(`Unknown ${label} panel authority.`);
    const { state, chatId } = identity();
    const target = { state, chatId }, fence = signal();
    if (component !== 'global-config' && (target.state !== 'loaded' || !target.chatId)) throw new Error(`A loaded ${label} campaign is required.`);
    let view, staged = {}, pending = null, running = null, timer = null, unregister = null;
    let transformTail = Promise.resolve(), unregisterTransforms = null;
    const isCurrent = () => !fence.aborted && identity().chatId === target.chatId
        && (component === 'global-config' || identity().state === 'loaded');
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error(`The ${label} panel campaign changed.`), { code: 'CHAT_CHANGED' }); };
    function inspect() {
        view = read(component, { ...(component === 'global-config' ? {} : { chatId: target.chatId }), fields: [] });
        if (view.scopeId !== (component === 'global-config' ? 'current' : target.chatId) || !Number.isSafeInteger(view.revision)) {
            throw new Error(`The ${label} panel authority is not loaded.`);
        }
    }
    const cancelTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    function onAbort() { cancelTimer(); staged = {}; unregister?.(); unregister = null; }
    async function flush() {
        cancelTimer();
        if (running) return running.then(() => { if (pending || Object.keys(staged).length) return flush(); });
        running = (async () => {
            const changed = new Set();
            while (pending || Object.keys(staged).length) {
                assertCurrent();
                if (!pending) {
                    pending = { values: staged, options: { expectedRevision: view.revision, mutationId: mutationId(),
                        ...(component === 'global-config' ? {} : { chatId: target.chatId, component }) } };
                    staged = {};
                }
                const result = await (component === 'global-config' ? global : campaign)(pending.values, pending.options);
                assertCurrent();
                if (result?.scopeId !== view.scopeId || result.component !== component || !Number.isSafeInteger(result.revision)
                    || result.revision < view.revision || result.revision > view.revision + 1
                    || Object.entries(pending.values).some(([key, value]) => !matches(result.value?.[key], value, key))) {
                    throw new Error(`Invalid ${label} preference acknowledgement. Reload the panel.`);
                }
                for (const key of Object.keys(pending.values)) changed.add(key);
                view = result; pending = null;
            }
            cancelTimer(); unregister?.(); unregister = null; fence.removeEventListener('abort', onAbort);
            if (changed.size) onSaved({ component, keys: [...changed] });
        })().catch(error => { if (isCurrent()) onError(error); throw error; }).finally(() => { running = null; });
        return running;
    }
    function stage(values, delay = 600) {
        assertCurrent();
        const keys = Object.keys(values || {});
        if (!keys.length || keys.some(key => !fields[component].includes(key) || !valid(key, values[key]))
            || !validGroup(component, keys, values)) throw new TypeError(`Valid owning ${label} preference fields are required.`);
        if (!pending && !running && !Object.keys(staged).length) inspect();
        staged = { ...staged, ...structuredClone(values) };
        if (!unregister) { unregister = register(flush); fence.addEventListener('abort', onAbort, { once: true }); }
        cancelTimer(); if (delay > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, delay);
    }
    function transform(selected, derive) {
        assertCurrent();
        if (!Array.isArray(selected) || selected.some(key => !fields[component].includes(key)) || typeof derive !== 'function') throw new TypeError('Explicit owning transform fields are required.');
        const inspectedFields = [...selected];
        const task = transformTail.catch(() => {}).then(async () => {
            await flush(); assertCurrent();
            const current = read(component, { ...(component === 'global-config' ? {} : { chatId: target.chatId }), fields: inspectedFields });
            if (current.scopeId !== (component === 'global-config' ? 'current' : target.chatId)) throw new Error(`The ${label} transform authority changed.`);
            stage(derive(current.value), 0); await flush();
        });
        transformTail = task;
        unregisterTransforms ||= register(() => transformTail);
        void task.finally(() => { if (transformTail === task) { unregisterTransforms?.(); unregisterTransforms = null; } }).catch(() => {});
        return task;
    }
    return { isCurrent, stage, flush, transform, hasPending: key => Object.hasOwn(staged, key) || Object.hasOwn(pending?.values || {}, key),
        async save(values) {
            assertCurrent();
            const selected = Object.keys(values || {});
            const retry = pending && !Object.keys(staged).length && selected.length === Object.keys(pending.values).length
                && selected.every(key => Object.hasOwn(pending.values, key) && matches(pending.values[key], values[key], key));
            if (!retry) stage(values, 0);
            await flush();
        } };
}

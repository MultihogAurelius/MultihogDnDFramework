import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues, commitGlobalValues, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';

const fields = {
    'global-config': ['worldProgressionEnabled', 'worldProgressionIntervalHours'],
    'campaign-config': ['worldProgressionLocationsPerReport'],
    scheduler: ['worldProgressionLastFiredAtMinutes', 'worldProgressionLastFiredPeriodLabel'],
};
function valid(key, value) {
    if (key === 'worldProgressionEnabled') return typeof value === 'boolean';
    if (key === 'worldProgressionIntervalHours') return Number.isSafeInteger(value) && value >= 1;
    if (key === 'worldProgressionLocationsPerReport') return Number.isSafeInteger(value) && value >= 1 && value <= 12;
    return key === 'worldProgressionLastFiredAtMinutes' ? value === -1 : key === 'worldProgressionLastFiredPeriodLabel' && value === '';
}

export function readWorldPanelState({ identity = getChatIdentity, read = readStateComponent } = {}) {
    const target = identity();
    const result = { ...read('global-config', { fields: fields['global-config'] }).value };
    if (target.state !== 'loaded' || !target.chatId) return { ...result, currentMemo: '', available: false };
    for (const [component, selected] of [...Object.entries(fields).filter(([name]) => name !== 'global-config'), ['tracker', ['currentMemo']]]) {
        const view = read(component, { chatId: target.chatId, fields: selected });
        if (view.scopeId !== target.chatId) throw new Error('The World Progression campaign is not loaded.');
        Object.assign(result, view.value);
    }
    return { ...result, available: true };
}

/** A World panel owns scalar preferences or one atomic timeline reset, never a settings snapshot. */
export function createWorldPanelEditor(component, { identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    campaign = commitCampaignValues, global = commitGlobalValues, register = registerStateSaveDrain,
    mutationId = () => crypto.randomUUID(), onSaved = () => {}, onError = () => {} } = {}) {
    if (!fields[component]) throw new TypeError('Unknown World panel authority.');
    const target = identity(), fence = signal();
    if (component !== 'global-config' && (target.state !== 'loaded' || !target.chatId)) throw new Error('A loaded World campaign is required.');
    let view, staged = {}, pending = null, running = null, timer = null, unregister = null;
    const isCurrent = () => !fence.aborted && identity().chatId === target.chatId
        && (component === 'global-config' || identity().state === 'loaded');
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('The World panel campaign changed.'), { code: 'CHAT_CHANGED' }); };
    function inspect() {
        view = read(component, { ...(component === 'global-config' ? {} : { chatId: target.chatId }), fields: fields[component] });
        if (view.scopeId !== (component === 'global-config' ? 'current' : target.chatId)) throw new Error('The World panel authority is not loaded.');
    }
    const cancelTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    function onAbort() { cancelTimer(); staged = {}; unregister?.(); unregister = null; }
    async function flush() {
        cancelTimer(); if (running) return running;
        running = (async () => {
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
                    || Object.entries(pending.values).some(([key, value]) => result.value?.[key] !== value)) {
                    throw new Error('Invalid World preference acknowledgement. Reload the panel.');
                }
                view = result; pending = null;
            }
            cancelTimer(); unregister?.(); unregister = null; fence.removeEventListener('abort', onAbort);
            onSaved();
        })().catch(error => { if (isCurrent()) onError(error); throw error; }).finally(() => { running = null; });
        return running;
    }
    function stage(values, delay = 600) {
        assertCurrent();
        const keys = Object.keys(values || {});
        if (!keys.length || keys.some(key => !fields[component].includes(key) || !valid(key, values[key]))
            || (component === 'scheduler' && keys.length !== 2)) throw new TypeError('Valid owning World preference fields are required.');
        if (!pending && !running && !Object.keys(staged).length) inspect();
        staged = { ...staged, ...values };
        if (!unregister) { unregister = register(flush); fence.addEventListener('abort', onAbort, { once: true }); }
        cancelTimer(); if (delay > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, delay);
    }
    return { isCurrent, stage, flush, async save(values) { stage(values, 0); await flush(); } };
}

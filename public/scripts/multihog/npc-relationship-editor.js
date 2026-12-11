import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { appStateClient } from '../app-state-client.js';
import { commitNpcRelationshipValue, flushStateSaves, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';

async function inspect(body) {
    const response = await appStateClient.post('/api/multihog/npc/relationship/read', body), result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Relationship inspection failed.'), { code: result.code, status: response.status });
    return result;
}
const conflict = () => Object.assign(new Error('The NPC relationship view changed. Reopen its card.'), { code: 'REVISION_CONFLICT' });

export async function createNpcRelationshipEditor(entryId, { identity = getChatIdentity, signal = getChatViewSignal,
    read = inspect, write = commitNpcRelationshipValue, flush = flushStateSaves, register = registerStateSaveDrain,
    mutationId = generateUuid } = {}) {
    const loaded = identity(), target = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision, loadToken: loaded.loadToken }, fence = signal();
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId && identity().revision === target.revision;
    if (target.state !== 'loaded' || !target.chatId || typeof entryId !== 'string') throw conflict();
    await flush(); if (!isCurrent()) throw conflict();
    let view = await read({ chatId: target.chatId, expectedRevision: target.revision, loadToken: target.loadToken, entryId });
    if (!isCurrent() || view.inspection?.chatId !== target.chatId || view.inspection.entryId !== entryId
        || view.inspection.chatRevision !== target.revision || !Number.isSafeInteger(view.inspection.trackerRevision)
        || !Number.isSafeInteger(view.inspection.max) || view.inspection.max < 10 || view.inspection.max > 10000
        || !['friendship', 'affection'].every(field => Number.isSafeInteger(view.relationship?.[field])) || !Array.isArray(view.log)) throw conflict();
    let pending = null, running = null, unregister = null;
    async function send() {
        if (running) return running;
        running = (async () => {
            if (!isCurrent()) throw conflict();
            const result = await write(pending);
            view = { inspection: result.inspection, relationship: { friendship: result.value.npcRelationshipValues?.[entryId]?.friendship ?? 0,
                affection: result.value.npcRelationshipValues?.[entryId]?.affection ?? 0 }, log: result.value.npcRelationshipLog?.[entryId] || [] };
            pending = null; unregister?.(); unregister = null;
            return { ...structuredClone(view), detached: !isCurrent() };
        })().finally(() => { running = null; });
        return running;
    }
    return { isCurrent, get max() { return view.inspection.max; }, get relationship() { return structuredClone(view.relationship); },
        get log() { return structuredClone(view.log); }, get hasPending() { return Boolean(pending); },
        async save(operation) {
            if (!isCurrent()) throw conflict();
            if (running) throw new Error('Wait for the pending NPC relationship change.');
            if (!operation || !['set', 'clear-log'].includes(operation.type)
                || Object.keys(operation).some(key => !(operation.type === 'set' ? ['type', 'field', 'value'] : ['type']).includes(key))
                || (operation.type === 'set' && (!['friendship', 'affection'].includes(operation.field)
                    || !Number.isSafeInteger(operation.value) || Math.abs(operation.value) > view.inspection.max))) throw new TypeError('A bounded relationship intent is required.');
            if (pending && JSON.stringify(operation) !== JSON.stringify(pending.operation)) throw new Error('Retry the pending relationship change before a different edit.');
            if (!pending) {
                pending = { inspection: structuredClone(view.inspection), operation: structuredClone(operation), loadToken: target.loadToken, mutationId: mutationId() };
                unregister = register(() => pending ? send() : Promise.resolve());
            }
            return send();
        },
    };
}

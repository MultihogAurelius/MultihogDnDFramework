import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getRequestHeaders } from '../../script.js';
import { readCampaignLoreContext } from './lore-catalog.js';
import { flushStateSaves, refreshDatabaseCampaign } from '../extensions/multihog/src/state/sqlite-state-store.js';

const components = ['tracker', 'map', 'scheduler', 'campaign-config'];

/** One inspected map and its retry envelope remain bound to the original campaign view. */
export async function createManualMapEditor(siteId, { context = readCampaignLoreContext, request = multihogFetch,
    headers = getRequestHeaders, flush = flushStateSaves, refresh = refreshDatabaseCampaign, mutationId = generateUuid,
} = {}) {
    const target = context();
    const isCurrent = () => {
        const live = context();
        return Boolean(target && !target.signal?.aborted && live?.chatId === target.chatId && live?.scopeId === target.scopeId);
    };
    const assertCurrent = () => {
        if (!isCurrent()) throw Object.assign(new Error('The map editor belongs to a previous campaign view. Reopen it.'), { code: 'CHAT_CHANGED' });
    };
    const post = async (endpoint, body) => {
        const response = await request(endpoint, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.error || 'Map edit request failed.'), { code: result.code, status: response.status });
        return result;
    };
    assertCurrent();
    if (!/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(String(siteId || ''))) throw new TypeError('An immutable mapped entry ID is required.');
    await flush(); assertCurrent();
    let view;
    try { view = await post('/api/multihog/maps/inspect', { chatId: target.chatId, siteId }); }
    catch (error) { assertCurrent(); throw error; }
    assertCurrent();
    if (view.chatId !== target.chatId || view.scopeId !== target.scopeId || view.siteId !== siteId
        || !Number.isSafeInteger(view.bookRevision) || view.bookRevision < 1 || !view.document || Array.isArray(view.document)
        || typeof view.document !== 'object' || components.some(key => !Number.isSafeInteger(view.expectedRevisions?.[key]) || view.expectedRevisions[key] < 0)) {
        throw new Error('Invalid map inspection. No edit can be saved.');
    }
    let pending = null, running = null, acknowledged = null, completed = null;
    async function perform(command) {
        assertCurrent();
        const signature = JSON.stringify(command);
        if (pending && signature !== pending.signature) throw new Error('Retry the pending map edit or reopen before changing it.');
        if (completed) return completed;
        pending ||= { signature, envelope: { chatId: target.chatId, siteId, expectedBookRevision: view.bookRevision,
            expectedRevisions: structuredClone(view.expectedRevisions), mutationId: mutationId(),
            command: JSON.parse(signature) } };
        if (running) return running;
        running = (async () => {
            await flush(); assertCurrent();
            acknowledged ||= await post('/api/multihog/evolution/sandbox/commit', pending.envelope);
            const flag = command.type === 'replace-map' ? 'mapReplaced' : 'mapRemoved';
            if (acknowledged.chatId !== target.chatId || acknowledged.entryId !== siteId || acknowledged[flag] !== true
                || acknowledged.mutationId !== pending.envelope.mutationId || !Array.isArray(acknowledged.affectedIds)
                || !acknowledged.affectedIds.includes(siteId)) {
                acknowledged = null;
                throw new Error('Invalid map acknowledgement. Reopen before continuing.');
            }
            if (isCurrent()) await refresh(target.chatId);
            return completed = { ...acknowledged, detached: !isCurrent() };
        })().finally(() => { running = null; });
        return running;
    }
    return Object.freeze({
        get document() { return structuredClone(view.document); },
        isCurrent, assertCurrent,
        save: document => perform({ type: 'replace-map', document }),
        detach: () => perform({ type: 'detach-map' }),
    });
}

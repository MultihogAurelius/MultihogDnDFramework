import { afterEach, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, commitNpcRelationshipValue } from '../src/state/sqlite-state-store.js';
afterEach(() => vi.unstubAllGlobals());
it('serializes only the inspected operation and rejects a bodyless clear acknowledgement before any cache adoption', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const inspection = { chatId: 'chat', chatRevision: 7, entryId: 'NPC:3', entryRevision: 1, scopeId: 'chat', scopeRevision: 1, campaignRevision: 0, trackerRevision: 3, max: 150 };
    const values = { currentMemo: 'Preserved memo', npcRelationshipValues: { 'NPC:3': { friendship: 25 } } };
    const requests = []; let malformed = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} }, campaign: {
            tracker: { revision: 3, value: { currentMemo: 'Preserved memo' } }, 'campaign-config': { revision: 0, value: {} } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        expect(url).toBe('/api/multihog/npc/relationship/commit'); requests.push(body);
        return new Response(JSON.stringify({ scopeId: 'chat', component: 'tracker', entryId: 'NPC:3', mutationId: body.mutationId,
            revision: body.inspection.trackerRevision + 1, inspection: { ...body.inspection, trackerRevision: body.inspection.trackerRevision + 1 },
            operation: body.operation, affectedIds: ['NPC:3'], ...(malformed ? {} : { value: values }) }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat' });
    const request = { inspection, operation: { type: 'set', field: 'friendship', value: 25 }, loadToken: 'token', mutationId: 'owned' };
    await commitNpcRelationshipValue(request); expect(requests).toEqual([request]);
    expect(readStateComponent('tracker', { fields: ['currentMemo', 'npcRelationshipValues'] })).toMatchObject({ revision: 4, value: values });
    malformed = true;
    await expect(commitNpcRelationshipValue({ ...request, inspection: { ...inspection, trackerRevision: 4 }, operation: { type: 'clear-log' }, mutationId: 'bad' }))
        .rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    expect(readStateComponent('tracker', { fields: ['currentMemo'] })).toMatchObject({ revision: 4, value: { currentMemo: 'Preserved memo' } });
});

import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { createEvolutionPanelEditor } from '../../../multihog/evolution-panel-state.js';
afterEach(() => vi.unstubAllGlobals());
it('retries a sparse timeline reset through the actual owning store and receipt write barrier', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let accepted;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} }, campaign: {
            scheduler: { revision: 4, value: { mapEvolutionLastFiredBySite: { 'LOC:1': 120 }, mapEvolutionTickCount: 3 } },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/campaign/commit') throw new Error(`Unexpected ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Lost timeline acknowledgement'); }
        expect(body).toEqual(accepted);
        return new Response(JSON.stringify({ revision: 5, value: { mapEvolutionTickCount: 3 } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = createEvolutionPanelEditor('scheduler', { mutationId: () => 'evo-reset-retry' });
    editor.stage({ mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {} }, 0);
    await expect(flushStateSaves()).rejects.toThrow('Lost timeline');
    expect(readStateComponent('scheduler', { fields: ['mapEvolutionLastFiredBySite'] }).value.mapEvolutionLastFiredBySite).toEqual({ 'LOC:1': 120 });
    expect(appStateClient.writable).toBe(false); await flushStateSaves();
    expect(requests[0]).toEqual(requests[1]); expect(requests[0]).toMatchObject({ chatId: 'chat-a', component: 'scheduler', expectedRevision: 4, mutationId: 'evo-reset-retry',
        operations: [{ type: 'delete', path: 'mapEvolutionLastFiredBySite' }] });
    expect(readStateComponent('scheduler', { fields: ['mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite', 'mapEvolutionTickCount'] }).value)
        .toEqual({ mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {}, mapEvolutionTickCount: 3 });
    expect(appStateClient.writable).toBe(true); expect(getStateStoreStatus()).toMatchObject({ dirty: false, pending: false });
});

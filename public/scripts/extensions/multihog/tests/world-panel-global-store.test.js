import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { createWorldPanelEditor } from '../../../multihog/world-panel-state.js';

afterEach(() => vi.unstubAllGlobals());
it('preserves an explicit global mutation ID through the actual uncertain-write barrier and serialized global queue', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let accepted;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 3, value: {} }, campaign: {}, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/global/commit') throw new Error(`Unexpected ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Lost global acknowledgement'); }
        expect(body).toEqual(accepted);
        return new Response(JSON.stringify({ revision: 4, value: { worldProgressionEnabled: true } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = createWorldPanelEditor('global-config', { mutationId: () => 'global-world-retry' });
    editor.stage({ worldProgressionEnabled: true }, 0);
    expect(getStateStoreStatus()).toMatchObject({ dirty: true, pending: true });
    await expect(flushStateSaves()).rejects.toThrow('Lost global');
    expect(readStateComponent('global-config', { fields: ['worldProgressionEnabled'] }).value.worldProgressionEnabled).toBe(false);
    expect(appStateClient.writable).toBe(false);
    await flushStateSaves();
    expect(requests).toHaveLength(2); expect(requests[0]).toMatchObject({ mutationId: 'global-world-retry', expectedRevision: 3 });
    expect(appStateClient.writable).toBe(true); expect(getStateStoreStatus()).toMatchObject({ dirty: false, pending: false });
});

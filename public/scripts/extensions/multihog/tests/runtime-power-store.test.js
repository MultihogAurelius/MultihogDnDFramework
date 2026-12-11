import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }), getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, commitRuntimePower, commitGlobalValues } from '../src/state/sqlite-state-store.js';
import { createRuntimePowerController } from '../../../multihog/runtime-power.js';

afterEach(() => vi.unstubAllGlobals());
it('real store retries a lost power acknowledgement, adopts only validated state and blocks a malformed acknowledgement', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    let revision = 1, value = { debugMode: true }, receipt, malformed = false; const requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision, value }, campaign: {}, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/runtime/power') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (malformed) return new Response(JSON.stringify({ ...receipt, enabled: true, revision: 3, chatId: 'foreign' }));
        if (!receipt) {
            revision++; value = { ...value, enabled: false };
            receipt = { scope: 'global', scopeId: 'current', component: 'global-config', revision, value, enabled: false,
                chatId: body.chatId, mutationId: body.mutationId, cancelledRunIds: ['stopped-manual-run'] };
            throw new TypeError('Lost power acknowledgement');
        }
        return new Response(JSON.stringify(receipt));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    await expect(commitGlobalValues({ enabled: false }, { expectedRevision: 1 })).rejects.toThrow('runtime intent');
    const controller = createRuntimePowerController({ mutationId: () => 'power-retry' });
    await expect(controller.set(false)).rejects.toThrow('Lost power'); expect(appStateClient.writable).toBe(false);
    expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(true);
    await controller.set(false); expect(requests[0]).toEqual(requests[1]); expect(appStateClient.writable).toBe(true);
    expect(readStateComponent('global-config', { fields: ['enabled', 'debugMode'] }).value).toEqual({ enabled: false, debugMode: true });
    malformed = true;
    await expect(commitRuntimePower({ chatId: 'chat-a', enabled: true, expectedRevision: 2, mutationId: 'bad-ack' })).rejects.toThrow('Invalid runtime power');
    expect(appStateClient.writable).toBe(false);
    expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(false);
});

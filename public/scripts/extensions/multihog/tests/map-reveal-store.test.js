import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { createMapRevealEditor, readMapRevealValue } from '../../../multihog/map-reveal-control.js';

afterEach(() => vi.unstubAllGlobals());

it('retries an acknowledged-on-server reveal through the actual client write barrier and owning store', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let accepted = null;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} },
            campaign: { map: { revision: 0, value: {} } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/campaign/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Connection lost after server commit'); }
        expect(body).toEqual(accepted); // Model the server receipt: retry returns the original result, not a second mutation.
        return new Response(JSON.stringify({ revision: 1, value: { dungeonMapRevealAll: true } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = createMapRevealEditor({ mutationId: () => 'retained-reveal' });
    await expect(editor.set(true)).rejects.toThrow('Connection lost');
    expect(editor.value).toBe(false); expect(readMapRevealValue()).toBe(false);
    expect(appStateClient.writable).toBe(false); expect(getStateStoreStatus().unsafe).toBe(true);
    expect(() => appStateClient.beginWrite({ mutationId: 'unrelated' })).toThrow('blocked');
    await expect(editor.set(true)).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(2); expect(requests[0].mutationId).toBe('retained-reveal');
    expect(readMapRevealValue()).toBe(true); expect(appStateClient.writable).toBe(true); expect(getStateStoreStatus().unsafe).toBe(false);
});

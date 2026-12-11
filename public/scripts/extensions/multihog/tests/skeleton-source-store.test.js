import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'a' }), getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves } from '../src/state/sqlite-state-store.js';
import { openSkeletonSourceEditor } from '../../../multihog/skeleton-source-editor.js';
afterEach(() => vi.unstubAllGlobals());

it('keeps acknowledged source state unchanged after a lost reply, then retries the same queued receipt through the real store', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    let revision = 3, selected = [], lose = true;
    const requests = [], receipts = new Map();
    const inspect = () => ({ chatId: 'a', scopeId: 'a', chatRevision: 1, scopeRevision: 0, configRevision: 0, mapRevision: revision,
        books: [{ id: 10, name: 'Mutable', revision: 1 }], selectedBookIds: [...selected], selectionValid: true,
        policy: { useExisting: true, useLorebooks: false, lorebookOnly: false }, token: 'a'.repeat(64) });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} }, campaign: {
            map: { revision, value: { worldProgressionSkeletonLorebookFilter: [...selected], dungeonMapRevealAll: true } },
            'campaign-config': { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/skeleton/sources/inspect') return new Response(JSON.stringify(inspect()));
        if (url !== '/api/multihog/skeleton/sources/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (!receipts.has(body.mutationId)) {
            expect(body.mapRevision).toBe(revision); selected = [...body.operations[0].bookIds]; revision++;
            const { books: _books, ...inspection } = inspect(); receipts.set(body.mutationId, { ok: true, chatId: 'a', mutationId: body.mutationId, inspection });
        }
        if (lose) { lose = false; throw new TypeError('lost source response'); }
        return new Response(JSON.stringify(receipts.get(body.mutationId)));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'a' });
    const editor = await openSkeletonSourceEditor({ mutationId: () => 'source-retry' });
    await expect(editor.select([10])).rejects.toThrow('lost source response');
    expect(readStateComponent('map', { fields: ['worldProgressionSkeletonLorebookFilter'] }).value.worldProgressionSkeletonLorebookFilter).toEqual([]);
    expect(appStateClient.writable).toBe(false); await expect(flushStateSaves()).rejects.toThrow('lost source response');
    await editor.select([10]); await flushStateSaves(); expect(requests[0]).toEqual(requests[1]); expect(receipts.size).toBe(1);
    expect(editor.view.books).toEqual([{ id: 10, name: 'Mutable', revision: 1 }]); expect(appStateClient.writable).toBe(true);
    expect(readStateComponent('map', { fields: ['worldProgressionSkeletonLorebookFilter', 'dungeonMapRevealAll'] }).value)
        .toEqual({ worldProgressionSkeletonLorebookFilter: [10], dungeonMapRevealAll: true });
});

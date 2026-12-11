import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { openEvolutionSiteEditor } from '../../../multihog/evolution-site-editor.js';

afterEach(() => vi.unstubAllGlobals());

it('uses the real revision queue and write barrier, drains in-flight edits and retries a lost acknowledgement exactly once', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = [], receipts = new Map(); let revision = 3, selectedIds = [], lose = true, release, sent;
    const dispatched = new Promise(resolve => { sent = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const inspection = () => ({ chatId: 'chat-a', scopeId: 'chat-a', token: 'a'.repeat(64),
        revisions: { global: 0, config: 0, map: revision, scheduler: 0 },
        sites: [{ id: 'LOC:1', label: 'Ward', current: true, bookRevision: 1 }],
        selectedIds: [...selectedIds], intervals: {}, policy: { mapEvolutionIntervalHours: 8 } });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} }, campaign: {
            map: { revision, value: { mapEvolutionSelectedSiteIds: [...selectedIds], dungeonMapRevealAll: true } },
            scheduler: { revision: 0, value: {} }, 'campaign-config': { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/evolution/sites/inspect') return new Response(JSON.stringify(inspection()));
        if (url !== '/api/multihog/evolution/sites/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (!receipts.has(body.mutationId)) {
            expect(body.expectedRevisions.map).toBe(revision);
            selectedIds = [...body.operations[0].ids]; revision++;
            receipts.set(body.mutationId, { ok: true, chatId: 'chat-a', mutationId: body.mutationId, inspection: inspection() });
        }
        if (lose) { sent(); await gate; lose = false; throw new TypeError('Lost site acknowledgement'); }
        return new Response(JSON.stringify(receipts.get(body.mutationId)));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = await openEvolutionSiteEditor({ mutationId: () => 'site-retry' });
    const pending = editor.selectMode('all');
    const rejected = expect(pending).rejects.toThrow('Lost site acknowledgement');
    await dispatched;
    let drained = false;
    const drain = flushStateSaves().finally(() => { drained = true; });
    const drainRejected = expect(drain).rejects.toThrow('Lost site acknowledgement');
    await Promise.resolve(); expect(drained).toBe(false);
    release(); await Promise.all([rejected, drainRejected]);
    expect(editor.view.selectedIds).toEqual([]);
    expect(readStateComponent('map', { fields: ['mapEvolutionSelectedSiteIds'] }).value.mapEvolutionSelectedSiteIds).toEqual([]);
    expect(appStateClient.writable).toBe(false);
    await editor.selectMode('all'); await flushStateSaves();
    expect(requests[0]).toEqual(requests[1]); expect(receipts.size).toBe(1);
    expect(editor.view.selectedIds).toEqual(['LOC:1']); expect(appStateClient.writable).toBe(true);
    expect(getStateStoreStatus().unsafe).toBe(false);
    expect(readStateComponent('map', { fields: ['mapEvolutionSelectedSiteIds', 'dungeonMapRevealAll'] }).value)
        .toEqual({ mapEvolutionSelectedSiteIds: ['LOC:1'], dungeonMapRevealAll: true });
});

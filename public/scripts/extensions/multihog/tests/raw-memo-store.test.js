import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves } from '../src/state/sqlite-state-store.js';
import { createRawMemoEditor } from '../../../multihog/raw-memo-editor.js';

afterEach(() => vi.unstubAllGlobals());

it('drains memo and quests through the real store, retries the same uncertain mutation, then accepts new typing', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const quests = [{ id: 'delivery', status: 'completed', title: 'Deliver' }];
    const requests = [], receipts = new Map(); let revision = 7, value = { currentMemo: 'Before', quests: [] }, lose = true;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} }, campaign: {
            tracker: { revision, value }, 'campaign-config': { revision: 2, value: { syspromptModules: {} } },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/campaign/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (!receipts.has(body.mutationId)) {
            expect(body.expectedRevision).toBe(revision);
            for (const operation of body.operations) {
                if (operation.type === 'delete') delete value[operation.path]; else value[operation.path] = structuredClone(operation.value);
            }
            receipts.set(body.mutationId, { revision: ++revision, value: structuredClone(value) });
        }
        if (lose) { lose = false; throw new TypeError('Lost memo acknowledgement'); }
        return new Response(JSON.stringify(receipts.get(body.mutationId)));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const saved = vi.fn(); let nonce = 0;
    const editor = createRawMemoEditor({ mutationId: () => `memo-${++nonce}`, onSaved: saved });
    editor.stage(`[QUESTS]\n${JSON.stringify(quests)}\n[/QUESTS]`);
    await expect(flushStateSaves()).rejects.toThrow('Lost memo');
    expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
    expect(saved).not.toHaveBeenCalled(); expect(appStateClient.writable).toBe(false);
    await flushStateSaves();
    expect(requests[0]).toEqual(requests[1]); expect(receipts.size).toBe(1);
    expect(readStateComponent('tracker', { fields: ['quests'] }).value.quests).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'delivery' })]));
    expect(appStateClient.writable).toBe(true);
    editor.stage('Next memo'); await flushStateSaves();
    expect(receipts.size).toBe(2); expect(requests[2]).toMatchObject({ expectedRevision: 8, mutationId: 'memo-2' });
    expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Next memo');
});

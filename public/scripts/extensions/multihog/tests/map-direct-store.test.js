import { afterEach, expect, it, vi } from 'vitest';
const fence = vi.hoisted(() => new AbortController());
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }), getChatViewSignal: () => fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, flushStateSaves, readStateComponent } from '../src/state/sqlite-state-store.js';
import { createMapDirectEditor } from '../../../multihog/map-direct-editor.js';

afterEach(() => { fence.abort(); vi.unstubAllGlobals(); });
it('drains real controller edits before navigation/run, retries the exact uncertain envelope and stops on conflicts', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    let revision = 0, value = {}, nonce = 0, loseNext = false, conflict = false;
    const receipts = new Map(), requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} },
            campaign: { 'campaign-config': { revision, value } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/campaign/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        expect(body.chatId).toBe('chat-a'); expect(body.component).toBe('campaign-config');
        expect(body.operations.every(op => ['mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen'].includes(op.path))).toBe(true);
        if (receipts.has(body.mutationId)) { const receipt = receipts.get(body.mutationId); expect(body).toEqual(receipt.body); return new Response(JSON.stringify(receipt.result)); }
        if (conflict) return new Response(JSON.stringify({ error: 'Changed' }), { status: 409 });
        expect(body.expectedRevision).toBe(revision);
        for (const op of body.operations) { if (op.type === 'delete') delete value[op.path]; else value[op.path] = op.value; }
        const result = { revision: ++revision, value: structuredClone(value) };
        receipts.set(body.mutationId, { body: structuredClone(body), result });
        if (loseNext) { loseNext = false; throw new TypeError('Lost acknowledgement'); }
        return new Response(JSON.stringify(result));
    }));
    await appStateClient.initialize(() => ({})); appStateClient.markNativeLoaded(); await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = createMapDirectEditor({ mutationId: () => `direct-${++nonce}` });
    editor.stage({ mapUpdaterDirectPrompt: 'Typed', mapUpdaterDirectLookback: 4 }); expect(requests).toHaveLength(0);
    await flushStateSaves(); expect(requests).toHaveLength(1); expect(editor.value.mapUpdaterDirectPrompt).toBe('Typed');
    loseNext = true; editor.stage({ mapUpdaterDirectPrompt: 'Original' }, 0);
    await expect(editor.flush()).rejects.toThrow('Lost acknowledgement'); expect(appStateClient.writable).toBe(false);
    editor.stage({ mapUpdaterDirectPrompt: 'Latest' }, 0); await flushStateSaves();
    expect(requests[1]).toEqual(requests[2]); expect(requests[3].expectedRevision).toBe(2);
    expect(editor.value.mapUpdaterDirectPrompt).toBe('Latest'); expect(appStateClient.writable).toBe(true);
    conflict = true; editor.stage({ mapUpdaterDirectPrompt: 'Conflicting' }, 0);
    await expect(flushStateSaves()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    const count = requests.length;
    await expect(flushStateSaves()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' }); expect(requests).toHaveLength(count);
    expect(readStateComponent('campaign-config').value.mapUpdaterDirectPrompt).toBe('Latest');
});

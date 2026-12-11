import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, getStateStoreStatus, readStateComponent } from '../src/state/sqlite-state-store.js';
import { createQuestArchiveEditor } from '../../../multihog/quest-archive-control.js';

afterEach(() => vi.unstubAllGlobals());

it('retries a quest dismissal through the actual store without optimistic removal or a second mutation', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const quests = [{ id: 'done', status: 'completed' }, { id: 'live', status: 'active', unknown: { keep: true } }];
    const requests = []; let accepted;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 0, value: {} },
            campaign: { tracker: { revision: 7, value: { quests, currentMemo: 'untouched memo' } } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/campaign/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Lost dismissal acknowledgement'); }
        expect(body).toEqual(accepted);
        return new Response(JSON.stringify({ revision: 8, value: { quests: quests.slice(1), currentMemo: 'untouched memo' } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const editor = createQuestArchiveEditor({ mutationId: () => 'quest-retry' });
    await expect(editor.dismiss('done')).rejects.toThrow('Lost dismissal');
    const read = () => readStateComponent('tracker', { chatId: 'chat-a', fields: ['quests', 'currentMemo'] });
    expect(read().value.quests).toEqual(quests); expect(appStateClient.writable).toBe(false);
    expect(() => appStateClient.beginWrite({ mutationId: 'unrelated' })).toThrow('blocked');
    await expect(editor.dismiss('done')).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(2); expect(requests[0]).toMatchObject({ mutationId: 'quest-retry', expectedRevision: 7 });
    expect(requests[0].operations).toEqual([{ type: 'set', path: 'quests', value: quests.slice(1) }]);
    expect(read().value).toEqual({ quests: quests.slice(1), currentMemo: 'untouched memo' });
    expect(appStateClient.writable).toBe(true); expect(getStateStoreStatus().unsafe).toBe(false);
});

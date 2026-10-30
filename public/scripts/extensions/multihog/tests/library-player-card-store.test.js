import { afterEach, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, commitLibraryPlayerCardValue } from '../src/state/sqlite-state-store.js';

afterEach(() => vi.unstubAllGlobals());
it('sends only the inspected ID/revisions, retries a lost reply and validates the entire acknowledgement before adopting it', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const record = { id: 'library-id', name: 'Sera', content: 'Merchant' }, requests = [];
    let loseReply = true, malformed = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 3, value: { npcLibrary: [record] } }, campaign: {
            tracker: { revision: 4, value: { currentMemo: 'Preserved memo' } }, 'campaign-config': { revision: 0, value: {} } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        expect(url).toBe('/api/multihog/npc-library/player-card'); requests.push(body);
        if (loseReply) { loseReply = false; throw new Error('lost reply'); }
        return new Response(JSON.stringify({ scopeId: 'chat', component: 'tracker', revision: body.expectedTrackerRevision + 1,
            mutationId: body.mutationId, libraryId: body.libraryId, globalRevision: body.expectedGlobalRevision, record,
            value: { currentMemo: 'Preserved memo', playerCharacter: { name: malformed ? 'Wrong card' : record.name, bio: record.content } } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat' });
    const input = { chatId: 'chat', expectedChatRevision: 7, expectedTrackerRevision: 4, expectedGlobalRevision: 3,
        libraryId: record.id, loadToken: 'token', mutationId: 'install' };
    await expect(commitLibraryPlayerCardValue(input)).rejects.toThrow('lost reply');
    expect(readStateComponent('tracker', { fields: ['playerCharacter'] }).revision).toBe(4);
    await commitLibraryPlayerCardValue(input); expect(requests).toEqual([input, input]);
    expect(readStateComponent('tracker', { fields: ['currentMemo', 'playerCharacter'] })).toMatchObject({ revision: 5,
        value: { currentMemo: 'Preserved memo', playerCharacter: { name: 'Sera', bio: 'Merchant' } } });
    malformed = true;
    await expect(commitLibraryPlayerCardValue({ ...input, expectedTrackerRevision: 5, mutationId: 'bad' })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    expect(readStateComponent('tracker', { fields: ['playerCharacter'] })).toMatchObject({ revision: 5, value: { playerCharacter: { name: 'Sera' } } });
});

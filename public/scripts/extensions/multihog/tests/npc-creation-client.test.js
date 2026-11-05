import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ identity: { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' },
    signal: { aborted: false }, refresh: vi.fn(), capture: vi.fn(), assert: vi.fn(), profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ refreshDatabaseCampaign: services.refresh }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: services.capture, assertUtilityEditorContext: services.assert }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
import { createNpcCreator } from '../../../multihog/npc-creation-client.js';

describe('revision-bound NPC creation', () => {
    const destination = { book: { id: 7, name: 'NPCs', revision: 3 }, scopeRevision: 4, trackerRevision: 5, campaignRevision: 6, globalRevision: 7 };
    const draft = { name: 'Sera', content: '[CORE]Captain[/CORE]', keywords: ['Sera'] };
    beforeEach(() => {
        vi.resetAllMocks(); services.identity = { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' }; services.signal = { aborted: false };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => destination }));
        services.refresh.mockResolvedValue({ refreshed: true });
        services.capture.mockReturnValue({ chat: { chatId: 'campaign', revision: 2 }, globalView: { revision: 7, value: {} }, campaignView: { revision: 6 }, trackerView: { revision: 5 } });
        services.profile.mockResolvedValue({ id: 'profile', revision: 8 });
        services.run.mockResolvedValue({ output: { npc: draft } });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('inspects the destination and sends only the reviewed draft plus loaded revision contract', async () => {
        const creator = await createNpcCreator('NPCs');
        fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, entryId: 'NPC:17' }) });
        expect(await creator.add(draft)).toMatchObject({ entryId: 'NPC:17' });
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ chatId: 'campaign', expectedChatRevision: 2, loadToken: 'token', destination, draft });
        expect(services.refresh).toHaveBeenCalledWith('campaign');
    });
    it('an ambiguous network failure retries the exact mutation and blocks altered drafts', async () => {
        const creator = await createNpcCreator('NPCs');
        fetch.mockRejectedValueOnce(new Error('Connection lost'));
        await expect(creator.add(draft)).rejects.toThrow('Connection lost');
        const first = JSON.parse(fetch.mock.calls[1][1].body);
        await expect(creator.add({ ...draft, name: 'Other' })).rejects.toThrow('pending NPC');
        fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, entryId: 'NPC:17' }) });
        await creator.add(draft);
        expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual(first);
    });
    it('refresh failure never causes a second creation after the first acknowledgement', async () => {
        const creator = await createNpcCreator('NPCs');
        fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, entryId: 'NPC:17' }) });
        services.refresh.mockRejectedValueOnce(new Error('Refresh failed'));
        await expect(creator.add(draft)).rejects.toThrow('Refresh failed');
        await expect(creator.add(draft)).resolves.toMatchObject({ entryId: 'NPC:17' });
        expect(fetch).toHaveBeenCalledTimes(2);
    });
    it('navigation during inspection and before approval cannot retarget a creation', async () => {
        fetch.mockImplementationOnce(async () => { services.signal.aborted = true; return { ok: true, json: async () => destination }; });
        await expect(createNpcCreator('NPCs')).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        services.signal = { aborted: false };
        const creator = await createNpcCreator('NPCs');
        services.identity = { ...services.identity, chatId: 'other' };
        await expect(creator.add(draft)).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(fetch).toHaveBeenCalledTimes(2);
    });
    it.each(['freeform', 'archetype'])('sends %s as a typed intent with all inspected state revisions', async mode => {
        const creator = await createNpcCreator('NPCs');
        expect(await creator.generate(mode, { name: 'Sera', concept: 'A captain', archetype: 'Rival' })).toEqual(draft);
        expect(services.run).toHaveBeenCalledWith(expect.objectContaining({ callerId: `panel-npc-${mode}`, purpose: 'NPC Creator',
            expectedGlobalRevision: 7, expectedCampaignRevision: 6, expectedTrackerRevision: 5,
            intent: { kind: `npc-${mode}`, name: 'Sera', concept: 'A captain', ...(mode === 'archetype' ? { archetype: 'Rival' } : {}) } }));
        expect(services.run.mock.calls[0][0]).not.toHaveProperty('messages');
        expect(fetch).toHaveBeenCalledTimes(1);
    });
    it('native imports send an inspected owner/checksum, never browser card bodies', async () => {
        const creator = await createNpcCreator('NPCs');
        fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'native-owner', checksum: 'checksum', name: 'Sera' }) });
        await creator.generate('minimal-review', { externalKey: 'sera.png', description: 'Untrusted browser body' });
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ externalKey: 'sera.png', loadToken: 'token', expectedRevision: 2 });
        expect(services.run.mock.calls[0][0].intent).toEqual({ kind: 'npc-minimal-review', source: { type: 'native', ownerId: 'native-owner', checksum: 'checksum' } });
    });
    it('library adaptation and literal reads identify one authoritative global record', async () => {
        const creator = await createNpcCreator('NPCs');
        await creator.generate('adapt', { libraryId: 'library-id', content: 'Browser body' });
        expect(services.run.mock.calls[0][0].intent).toEqual({ kind: 'npc-adapt', source: { type: 'library', id: 'library-id' } });
        fetch.mockResolvedValueOnce({ ok: true, json: async () => draft });
        expect(await creator.literal({ libraryId: 'library-id' })).toEqual(draft);
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ source: { type: 'library', id: 'library-id' }, expectedGlobalRevision: 7 });
    });
    it('detached generations and failed utilities never return an approval preview', async () => {
        const creator = await createNpcCreator('NPCs');
        services.run.mockImplementationOnce(async () => { services.signal.aborted = true; return { output: { npc: draft } }; });
        await expect(creator.generate('freeform', { concept: 'Captain' })).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        services.signal.aborted = false;
        services.run.mockRejectedValueOnce(new Error('Output truncated'));
        await expect(creator.generate('freeform', { concept: 'Captain' })).rejects.toThrow('Output truncated');
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

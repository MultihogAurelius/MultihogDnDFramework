import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ identity: { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' },
    signal: { aborted: false }, refresh: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ refreshDatabaseCampaign: services.refresh }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
import { createNpcCreator } from '../../../multihog/npc-creation-client.js';

describe('revision-bound NPC creation', () => {
    const destination = { book: { id: 7, name: 'NPCs', revision: 3 }, scopeRevision: 4, trackerRevision: 5, campaignRevision: 6, globalRevision: 7 };
    const draft = { name: 'Sera', content: '[CORE]Captain[/CORE]', keywords: ['Sera'] };
    beforeEach(() => {
        vi.resetAllMocks(); services.identity = { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' }; services.signal = { aborted: false };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => destination }));
        services.refresh.mockResolvedValue({ refreshed: true });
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
});

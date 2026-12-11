import { describe, it, expect, vi } from 'vitest';
import { createPromptReleaseController } from '../../../multihog/prompt-release-controller.js';

function fixture(chatId = 'a') {
    let target = { state: chatId ? 'loaded' : 'unloaded', chatId }, n = 0;
    let fence = new AbortController();
    const view = { chatId, chatRevision: chatId ? 7 : null,
        expectedRevisions: { 'global-config': 3, ...(chatId ? { 'campaign-config': 2, scheduler: 1, tracker: 0 } : {}) },
        release: { version: 'new', fingerprint: 'new-fingerprint' }, acknowledgedFingerprint: 'old', acknowledgedVersion: 'old',
        changedCategories: ['tracker', 'world'], autoUpdate: false };
    const inspect = vi.fn(async () => structuredClone(view));
    const commit = vi.fn(async request => ({ ok: true, ...structuredClone(request), release: view.release,
        revisions: { 'global-config': 4, 'campaign-config': 3, scheduler: 1, tracker: 0 } }));
    const choose = vi.fn(async () => ({ categories: ['tracker'] })), saveCartridge = vi.fn(async () => true), saved = vi.fn(), pending = vi.fn();
    const controller = createPromptReleaseController({ identity: () => target, signal: () => fence.signal, inspect, commit,
        choose, saveCartridge, onSaved: saved, onPending: pending, mutationId: () => `release-${++n}` });
    return { controller, view, inspect, commit, choose, saveCartridge, saved, pending,
        invalidate() { fence.abort(); },
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); fence = new AbortController(); } };
}
describe('captured prompt-release review', () => {
    it('acknowledges a fresh install without prompting or sending prompt snapshots', async () => {
        const f = fixture(); f.view.acknowledgedFingerprint = ''; f.view.acknowledgedVersion = '';
        await f.controller.startup(); expect(f.choose).not.toHaveBeenCalled();
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ chatId: '', expectedChatRevision: null,
            expectedRevisions: { 'global-config': 3 }, fingerprint: 'new-fingerprint', mutationId: 'release-1', categories: [] });
    });
    it('does not write an already acknowledged startup release', async () => {
        const f = fixture(); f.view.acknowledgedFingerprint = 'new-fingerprint'; f.view.acknowledgedVersion = 'new';
        await f.controller.startup(); expect(f.commit).not.toHaveBeenCalled(); expect(f.saved).not.toHaveBeenCalled();
    });
    it('automatic and manual actions use the same server intent without optimistic success', async () => {
        const f = fixture(); f.view.autoUpdate = true; let finish;
        f.commit.mockImplementationOnce(request => new Promise(resolve => { finish = () => resolve({ ...request, ok: true, release: f.view.release, revisions: f.view.expectedRevisions }); }));
        const running = f.controller.startup(); await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce());
        expect(f.choose).not.toHaveBeenCalled(); expect(f.commit.mock.calls[0][0].categories).toHaveLength(5); expect(f.saved).not.toHaveBeenCalled();
        finish(); await running; expect(f.saved).toHaveBeenCalledOnce();
    });
    it('retains the exact request after an uncertain acknowledgement, without reopening review', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new Error('lost release acknowledgement'));
        await expect(f.controller.review()).rejects.toThrow('lost release'); expect(f.controller.pending).toBe(true);
        await f.controller.review(); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.choose).toHaveBeenCalledOnce(); expect(f.inspect).toHaveBeenCalledOnce(); expect(f.saved).toHaveBeenCalledOnce();
    });
    it('Keep Custom has no reset categories and cancellation writes nothing', async () => {
        const f = fixture(); f.choose.mockResolvedValueOnce(null); await f.controller.review(); expect(f.commit).not.toHaveBeenCalled();
        f.choose.mockResolvedValueOnce({ categories: [], autoUpdate: true }); await f.controller.review();
        expect(f.commit.mock.calls[0][0]).toMatchObject({ categories: [], autoUpdate: true });
    });
    it('saves account-wide startup reviews after the chat view changes and skips a subsequent startup', async () => {
        const f = fixture('');
        f.view.changedCategories = ['lorebook'];
        f.choose.mockImplementationOnce(async () => { f.navigate(); return { categories: ['lorebook'] }; });
        f.commit.mockImplementationOnce(async request => {
            f.view.acknowledgedVersion = f.view.release.version;
            f.view.acknowledgedFingerprint = f.view.release.fingerprint;
            return { ...request, ok: true, release: f.view.release, revisions: { 'global-config': 4 } };
        });
        await f.controller.startup();
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ chatId: '', expectedChatRevision: null,
            expectedRevisions: { 'global-config': 3 }, fingerprint: 'new-fingerprint', mutationId: 'release-1', categories: ['lorebook'] });
        expect(f.saved).toHaveBeenCalledWith(expect.objectContaining({ ok: true }), { startup: true, reviewed: true });

        // A refresh begins in the unloaded state and reads the persisted acknowledgement.
        const refreshed = fixture('');
        refreshed.inspect.mockResolvedValueOnce(f.view);
        await refreshed.controller.startup();
        expect(refreshed.choose).not.toHaveBeenCalled();
        expect(refreshed.commit).not.toHaveBeenCalled();
    });
    it('saves Keep Custom even when startup invalidates the unloaded view', async () => {
        const f = fixture('');
        f.view.changedCategories = ['lorebook'];
        f.choose.mockImplementationOnce(async () => { f.invalidate(); return { categories: [] }; });
        await f.controller.startup();
        expect(f.commit).toHaveBeenCalledOnce();
        expect(f.saved).toHaveBeenCalledWith(expect.objectContaining({ ok: true }), { startup: true, reviewed: true });
    });
    it('keeps an automatic campaign update pending while no campaign is loaded', async () => {
        const f = fixture('');
        f.view.autoUpdate = true;
        await expect(f.controller.startup()).resolves.toEqual({ campaignRequired: true });
        expect(f.pending).toHaveBeenLastCalledWith(true);
        expect(f.commit).not.toHaveBeenCalled();
    });
    it('keeps tracker-only startup updates available for review without opening a popup on refresh', async () => {
        const f = fixture('');
        f.view.changedCategories = ['tracker'];
        await expect(f.controller.startup()).resolves.toEqual({ campaignRequired: true });
        await expect(f.controller.startup()).resolves.toEqual({ campaignRequired: true });
        expect(f.pending).toHaveBeenLastCalledWith(true);
        expect(f.choose).not.toHaveBeenCalled();
        expect(f.commit).not.toHaveBeenCalled();

        f.navigate();
        f.view.chatId = 'b';
        f.view.chatRevision = 7;
        Object.assign(f.view.expectedRevisions, { 'campaign-config': 2, scheduler: 1, tracker: 0 });
        await expect(f.controller.review()).resolves.toMatchObject({ ok: true, chatId: 'b', categories: ['tracker'] });
        expect(f.choose).toHaveBeenCalledOnce();
        expect(f.pending).toHaveBeenLastCalledWith(false);
    });
    it('defers manual campaign updates and cartridge backups before committing', async () => {
        const f = fixture('');
        await expect(f.controller.review()).resolves.toEqual({ campaignRequired: true });
        f.choose.mockResolvedValueOnce({ categories: [], saveCartridge: true });
        await expect(f.controller.review()).resolves.toEqual({ campaignRequired: true });
        expect(f.saveCartridge).not.toHaveBeenCalled();
        expect(f.commit).not.toHaveBeenCalled();
        f.navigate();
        f.view.chatId = 'b';
        f.view.chatRevision = 7;
        Object.assign(f.view.expectedRevisions, { 'campaign-config': 2, scheduler: 1, tracker: 0 });
        await expect(f.controller.review()).resolves.toMatchObject({ ok: true, chatId: 'b' });
        expect(f.commit).toHaveBeenCalledOnce();
    });
    it('backs up as a Cartridge before inspecting fresh revisions and resetting all', async () => {
        const f = fixture(); f.choose.mockResolvedValueOnce({ categories: [], saveCartridge: true });
        f.saveCartridge.mockImplementationOnce(async () => { f.view.expectedRevisions['global-config'] = 4; return true; });
        await f.controller.review(); expect(f.inspect).toHaveBeenCalledTimes(2); expect(f.saveCartridge).toHaveBeenCalledWith('new');
        expect(f.commit.mock.calls[0][0].expectedRevisions['global-config']).toBe(4); expect(f.commit.mock.calls[0][0].categories).toHaveLength(5);
    });
    it('a cancelled Cartridge save leaves prompts and acknowledgement unchanged', async () => {
        const f = fixture(); f.choose.mockResolvedValueOnce({ categories: [], saveCartridge: true }); f.saveCartridge.mockResolvedValueOnce(false);
        await f.controller.review(); expect(f.commit).not.toHaveBeenCalled(); expect(f.saved).not.toHaveBeenCalled();
    });
    it('lets Keep Custom replace a definitively rejected update on the next review', async () => {
        const f = fixture();
        f.commit.mockRejectedValueOnce(Object.assign(new Error('Campaign busy'), { code: 'GENERATION_IN_PROGRESS' }));
        await expect(f.controller.review()).rejects.toThrow('Campaign busy');
        expect(f.controller.pending).toBe(false);
        f.choose.mockResolvedValueOnce({ categories: [] });
        await f.controller.review();
        expect(f.commit.mock.calls.map(([request]) => request.categories)).toEqual([['tracker'], []]);
        expect(f.commit.mock.calls.map(([request]) => request.mutationId)).toEqual(['release-1', 'release-2']);
    });
    it('fences navigation before commit and suppresses late acknowledged UI', async () => {
        const f = fixture(); f.choose.mockImplementationOnce(async () => { f.navigate(); return { categories: ['world'] }; });
        await f.controller.review(); expect(f.commit).not.toHaveBeenCalled();
        const g = fixture(); g.commit.mockImplementationOnce(async request => { g.navigate(); return { ...request, ok: true }; });
        await g.controller.review(); expect(g.saved).not.toHaveBeenCalled();
    });
    it('rejects malformed acknowledgements and inspections without claiming success', async () => {
        const f = fixture(); f.commit.mockResolvedValueOnce({ ok: true, chatId: 'foreign' });
        await expect(f.controller.review()).rejects.toThrow('acknowledgement'); expect(f.controller.pending).toBe(true); expect(f.saved).not.toHaveBeenCalled();
        const g = fixture(); g.inspect.mockResolvedValueOnce({ ...g.view, chatId: 'foreign' });
        await expect(g.controller.review()).rejects.toThrow('inspection'); expect(g.commit).not.toHaveBeenCalled();
    });
});

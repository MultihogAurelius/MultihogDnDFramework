import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManifestEntryController } from '../../../multihog/manifest-entry-controller.js';

function fixture() {
    let context = { chatId: 'chat-a', scopeId: 'scope-a', signal: new AbortController().signal };
    const item = { id: 'NPC:1', owner: { ...context, id: 'NPC:1', revision: 3, entryRevision: 5, bookId: 7, bookRevision: 8 } };
    const request = vi.fn(async (_url, init) => { const body = JSON.parse(init.body); return { ok: true, json: async () => ({
        ok: true, chatId: body.chatId, scopeId: body.scopeId, entryId: body.entryId, bookId: body.bookId,
        bookRevision: 9, scopeRevision: body.action === 'delete' ? 4 : 3, mutationId: body.mutationId, action: body.action, affectedIds: [body.entryId],
    }) }; });
    const flush = vi.fn(async () => {}), refresh = vi.fn(async () => {}), notify = vi.fn();
    const controller = createManifestEntryController({ context: () => context, targetFor: value => value?.owner, request, flush, refresh, notify, mutationId: () => 'entry-1' });
    return { controller, item, request, flush, refresh, notify, navigate() { context = { chatId: 'chat-b', scopeId: 'scope-b' }; } };
}
describe('manifest entry intent controller', () => {
    it('uses the inspected immutable target and never sends an entry body for deletion or any scope snapshot', async () => {
        const f = fixture(); await f.controller.commit(f.item, 'delete');
        expect(JSON.parse(f.request.mock.calls[0][1].body)).toEqual({ chatId: 'chat-a', scopeId: 'scope-a', entryId: 'NPC:1', bookId: 7,
            expectedBookRevision: 8, expectedEntryRevision: 5, expectedScopeRevision: 3, mutationId: 'entry-1', action: 'delete' });
        expect(f.refresh).toHaveBeenCalledWith('chat-a'); expect(f.notify).toHaveBeenCalledOnce();
        await f.controller.commit(f.item, 'delete'); expect(f.request).toHaveBeenCalledOnce();
    });
    it('freezes edits before a yield, serializes retries and retains the same failed envelope', async () => {
        const f = fixture(); let finish; f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        f.request.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        const fields = { content: 'Captured' }, pending = f.controller.commit(f.item, 'edit', fields);
        const overlap = f.controller.commit(f.item, 'edit', fields);
        fields.content = 'Later edit'; finish(); await expect(pending).rejects.toThrow('Lost acknowledgement');
        await expect(overlap).rejects.toThrow('Lost acknowledgement');
        await expect(f.controller.commit(f.item, 'edit', fields)).rejects.toThrow('pending entry');
        await f.controller.commit(f.item, 'edit', { content: 'Captured' });
        expect(f.request.mock.calls[0][1].body).toBe(f.request.mock.calls[1][1].body);
    });
    it('retries only adoption after an acknowledged refresh failure', async () => {
        const f = fixture(); f.refresh.mockRejectedValueOnce(new Error('Refresh failed'));
        await expect(f.controller.commit(f.item, 'delete')).rejects.toThrow('Refresh failed');
        await f.controller.commit(f.item, 'delete'); expect(f.request).toHaveBeenCalledOnce(); expect(f.notify).toHaveBeenCalledOnce();
    });
    it('rejects unstamped targets, navigation before dispatch and malformed acknowledgements', async () => {
        const f = fixture(); await expect(f.controller.commit({ id: 'NPC:1' }, 'delete')).rejects.toThrow('inspected');
        let finish; f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.controller.commit(f.item, 'delete'); f.navigate(); finish();
        await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(f.request).not.toHaveBeenCalled();
        const g = fixture(); g.request.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, chatId: 'foreign' }) });
        await expect(g.controller.commit(g.item, 'delete')).rejects.toThrow('Invalid entry acknowledgement');
        expect(g.refresh).not.toHaveBeenCalled();
    });
    it('does not adopt or notify a late acknowledgement after navigation', async () => {
        const f = fixture(); let finish; const original = f.request.getMockImplementation();
        f.request.mockImplementationOnce((...args) => new Promise(resolve => { finish = async () => resolve(await original(...args)); }));
        const pending = f.controller.commit(f.item, 'delete'); await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
        f.navigate(); await finish(); expect(await pending).toMatchObject({ detached: true });
        expect(f.refresh).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    });
});

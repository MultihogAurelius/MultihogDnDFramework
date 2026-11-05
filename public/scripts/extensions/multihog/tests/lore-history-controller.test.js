import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createLoreHistoryController } from '../../../multihog/lore-history-controller.js';

const revision = 'a'.repeat(64), nextRevision = 'b'.repeat(64);
function fixture() {
    let view = new AbortController(), chatId = 'chat-a';
    const identity = () => ({ state: 'loaded', chatId });
    const list = vi.fn(async scopeId => ({ scopeId, revision, history: [{ id: 1, applied: true }] }));
    const acknowledge = async request => ({ ...request, revision: nextRevision,
        history: [{ id: 1, applied: false }], changed: true, affectedIds: ['NPC:1'] });
    const undo = vi.fn(acknowledge), redo = vi.fn(acknowledge), clear = vi.fn(acknowledge);
    const refresh = vi.fn(async () => {}), notify = vi.fn(), flush = vi.fn(async () => {});
    const read = vi.fn((_component, { chatId }) => ({ scopeId: chatId, value: {} }));
    const controller = createLoreHistoryController({ identity, viewSignal: () => view.signal, read, flush,
        list, undo, redo, clear, refresh, notify, mutationId: () => 'mutation-1' });
    return { controller, undo, redo, clear, list, refresh, notify, flush, read,
        navigate(id = 'chat-b') { view.abort(); view = new AbortController(); chatId = id; } };
}

describe('owned lore history review and retry envelopes', () => {
    it('inspects acknowledged immutable scope configuration after pending writes drain', async () => {
        const f = fixture(); const review = await f.controller.inspect();
        expect(f.flush).toHaveBeenCalledTimes(1);
        expect(f.read).toHaveBeenCalledWith('campaign-config', { chatId: 'chat-a', fields: ['lorebookScopeId'] });
        expect(f.list).toHaveBeenCalledWith('chat-a'); expect(Object.isFrozen(review)).toBe(true);
        const result = await f.controller.mutate('undo', review);
        expect(f.undo).toHaveBeenCalledWith({ scopeId: 'chat-a', expectedRevision: revision, mutationId: 'mutation-1', action: 'undo' });
        expect(f.refresh).toHaveBeenCalledWith('chat-a');
        expect(f.notify).toHaveBeenCalledWith({ chatId: 'chat-a', scopeId: 'chat-a', source: 'rollback',
            mutationId: 'mutation-1', revision: nextRevision, affectedIds: ['NPC:1'] });
        expect(await f.controller.mutate('undo', review)).toBe(result); expect(f.undo).toHaveBeenCalledTimes(1);
    });
    it('does not dispatch an uninspected, foreign or previous-view intent', async () => {
        const f = fixture(); await expect(f.controller.mutate('undo', {})).rejects.toThrow('owned history');
        const review = await f.controller.inspect(); f.navigate();
        await expect(f.controller.mutate('undo', review)).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.undo).not.toHaveBeenCalled();
    });
    it('does not query history during global-only startup', async () => {
        const list = vi.fn(), flush = vi.fn();
        const controller = createLoreHistoryController({ list, flush, identity: () => ({ state: 'idle' }) });
        await expect(controller.inspect()).rejects.toMatchObject({ code: 'CHAT_NOT_LOADED' });
        expect(list).not.toHaveBeenCalled(); expect(flush).not.toHaveBeenCalled();
    });
    it.each(['redo', 'clear'])('uses the same owned revision contract for %s', async action => {
        const f = fixture(); const review = await f.controller.inspect();
        await f.controller.mutate(action, review);
        expect(f[action]).toHaveBeenCalledWith({ scopeId: 'chat-a', expectedRevision: revision, mutationId: 'mutation-1', action });
        expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ source: action, chatId: 'chat-a' }));
    });
    it('shares one in-flight intent across overlapping callers', async () => {
        const f = fixture(); let finish;
        f.undo.mockImplementationOnce(request => new Promise(resolve => { finish = () => resolve({ ...request,
            revision: nextRevision, history: [], changed: true }); }));
        const review = await f.controller.inspect();
        const first = f.controller.mutate('undo', review), second = f.controller.mutate('undo', review);
        expect(f.undo).toHaveBeenCalledTimes(1); finish();
        expect(await first).toBe(await second); expect(f.notify).toHaveBeenCalledTimes(1);
    });
    it('navigation while flushing or listing cannot inspect the new chat accidentally', async () => {
        for (const stage of ['flush', 'list']) {
            const f = fixture(); let finish;
            f[stage].mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
            const pending = f.controller.inspect(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
            f.navigate(); finish({ scopeId: 'chat-a', revision, history: [] });
            await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
            expect(f.undo).not.toHaveBeenCalled();
        }
    });
    it('retains the same mutation ID and base after lost acknowledgement, even across a UI history refresh', async () => {
        const f = fixture(); f.undo.mockRejectedValueOnce(new Error('Response lost'));
        const review = await f.controller.inspect();
        await expect(f.controller.mutate('undo', review)).rejects.toThrow('Response lost');
        expect(await f.controller.inspect()).toBe(review); expect(f.list).toHaveBeenCalledTimes(1);
        await expect(f.controller.mutate('redo', review)).rejects.toMatchObject({ code: 'HISTORY_REVIEW_REQUIRED' });
        await f.controller.mutate('undo', review);
        expect(f.undo.mock.calls[0][0]).toBe(f.undo.mock.calls[1][0]);
        expect(f.notify).toHaveBeenCalledTimes(1);
    });
    it('does not publish an acknowledged old-chat mutation into the new campaign', async () => {
        const f = fixture(); let finish;
        f.undo.mockImplementationOnce(request => new Promise(resolve => { finish = () => resolve({ ...request,
            revision: nextRevision, history: [], changed: true }); }));
        const review = await f.controller.inspect(); const pending = f.controller.mutate('undo', review);
        f.navigate(); finish(); expect(await pending).toMatchObject({ detached: true });
        expect(f.refresh).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    });
    it('keeps the receipt identity if refreshing acknowledged components fails', async () => {
        const f = fixture(); f.refresh.mockRejectedValueOnce(new Error('Refresh failed'));
        const review = await f.controller.inspect();
        await expect(f.controller.mutate('undo', review)).rejects.toThrow('Refresh failed');
        await f.controller.mutate('undo', review);
        expect(f.undo.mock.calls[0][0]).toBe(f.undo.mock.calls[1][0]);
        expect(f.notify).toHaveBeenCalledTimes(1);
    });
    it('rejects wrong-target or malformed acknowledgements without success publication', async () => {
        const f = fixture(); const review = await f.controller.inspect();
        f.undo.mockResolvedValue({ scopeId: 'chat-b', revision: nextRevision, history: [], mutationId: 'mutation-1', action: 'undo' });
        await expect(f.controller.mutate('undo', review)).rejects.toMatchObject({ code: 'INVALID_HISTORY_ACK' });
        expect(f.refresh).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    });
});

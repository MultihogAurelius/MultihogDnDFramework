import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.mock('../../../multihog/manual-map-editor.js', () => ({ createManualMapEditor: mocks.inspect }));
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreManifest: vi.fn() }));
vi.mock('../../../multihog/scene-archive-client.js', () => ({ archiveCurrentScene: vi.fn() }));
vi.mock('../../../chat-submission-service.js', () => ({ isLorebookTaskRunning: () => false, stopLorebookTask: vi.fn() }));

describe('captured router map removal', () => {
    beforeEach(() => { vi.resetModules(); mocks.inspect.mockReset(); vi.stubGlobal('document', new EventTarget()); });
    afterEach(() => vi.unstubAllGlobals());
    it('singleflights inspection and publishes only once for concurrent acknowledged removal', async () => {
        let inspect;
        const editor = { isCurrent: () => true, detach: vi.fn(async () => ({ ok: true, chatId: 'chat-a' })) };
        mocks.inspect.mockImplementation(() => new Promise(resolve => { inspect = () => resolve(editor); }));
        const { deleteDungeonMapFromLocationEntry: remove } = await import('../router.js');
        const listener = vi.fn(); document.addEventListener('rt_lore_agent_updated', listener);
        try {
            const first = remove('LOC:1'), second = remove('LOC:1'); inspect();
            expect((await Promise.all([first, second])).every(r => r.ok)).toBe(true);
            expect(mocks.inspect).toHaveBeenCalledTimes(1); expect(listener).toHaveBeenCalledTimes(1);
            expect(listener.mock.calls[0][0].detail).toEqual({ chatId: 'chat-a', entryId: 'LOC:1' });
        } finally { document.removeEventListener('rt_lore_agent_updated', listener); }
    });
    it('retains the same inspected editor after acknowledgement loss', async () => {
        const editor = { isCurrent: () => true, detach: vi.fn().mockRejectedValueOnce(new Error('Lost acknowledgement'))
            .mockResolvedValueOnce({ ok: true, chatId: 'chat-a' }) };
        mocks.inspect.mockResolvedValue(editor);
        const { deleteDungeonMapFromLocationEntry: remove } = await import('../router.js');
        expect(await remove('LOC:1')).toMatchObject({ ok: false, error: 'Lost acknowledgement' });
        expect(await remove('LOC:1')).toMatchObject({ ok: true });
        expect(mocks.inspect).toHaveBeenCalledTimes(1); expect(editor.detach).toHaveBeenCalledTimes(2);
    });
    it('does not publish detached acknowledgements and reinspects on navigation', async () => {
        const editor = { isCurrent: () => false, detach: vi.fn(async () => ({ ok: true, chatId: 'chat-a', detached: true })) };
        mocks.inspect.mockResolvedValue(editor);
        const { deleteDungeonMapFromLocationEntry: remove } = await import('../router.js');
        const listener = vi.fn(); document.addEventListener('rt_lore_agent_updated', listener);
        try {
            expect(await remove('LOC:1')).toMatchObject({ ok: false, detached: true });
            await remove('LOC:1'); expect(mocks.inspect).toHaveBeenCalledTimes(2); expect(listener).not.toHaveBeenCalled();
        } finally { document.removeEventListener('rt_lore_agent_updated', listener); }
    });
    it('does not retain a failed inspection as a recoverable mutation', async () => {
        mocks.inspect.mockRejectedValue(new Error('Inspection failed'));
        const { deleteDungeonMapFromLocationEntry: remove } = await import('../router.js');
        await remove('LOC:1'); await remove('LOC:1'); expect(mocks.inspect).toHaveBeenCalledTimes(2);
    });
});

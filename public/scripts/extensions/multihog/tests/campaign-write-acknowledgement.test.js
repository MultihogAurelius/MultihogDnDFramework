import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMapDirectEditor } from '../../../multihog/map-direct-editor.js';

function fixture() {
    let target = { state: 'loaded', chatId: 'chat-a' }, nonce = 0;
    const fence = new AbortController(), drains = new Set(), error = vi.fn();
    const unregister = vi.fn();
    const register = vi.fn(fn => { drains.add(fn); return () => { drains.delete(fn); unregister(); }; });
    let stored = { scopeId: 'chat-a', component: 'campaign-config', revision: 4, value: {
        mapUpdaterDirectPrompt: '', mapUpdaterDirectLookback: 10, mapUpdaterDirectPromptOpen: false, routerLookback: 20 } };
    const read = vi.fn(() => structuredClone(stored));
    const commit = vi.fn(async (values, options) => {
        if (options.expectedRevision !== stored.revision) throw Object.assign(new Error('Revision conflict'), { code: 'REVISION_CONFLICT' });
        stored = { ...stored, revision: stored.revision + 1, value: { ...stored.value, ...values } };
        return { scopeId: options.chatId, component: options.component, revision: stored.revision, value: values };
    });
    const editor = createMapDirectEditor({ identity: () => target, signal: () => fence.signal, read, commit, register,
        mutationId: () => `direct-${++nonce}`, onError: error });
    return { editor, commit, read, register, unregister, drains, error, fence, navigate() { target = { state: 'loaded', chatId: 'chat-b' }; },
        externalChange() { stored = { ...stored, revision: stored.revision + 1 }; } };
}
afterEach(() => vi.useRealTimers());

describe('captured map direct-prompt acknowledgements', () => {
    it('coalesces typing for 600ms and persists only changed fields against the inspected revision', async () => {
        vi.useFakeTimers(); const f = fixture();
        f.editor.stage({ mapUpdaterDirectPrompt: 'First' }); f.editor.stage({ mapUpdaterDirectPrompt: 'Latest', mapUpdaterDirectLookback: 12 });
        expect(f.commit).not.toHaveBeenCalled(); expect(f.editor.value.mapUpdaterDirectPrompt).toBe('');
        await vi.advanceTimersByTimeAsync(599); expect(f.commit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.commit).toHaveBeenCalledWith({ mapUpdaterDirectPrompt: 'Latest', mapUpdaterDirectLookback: 12 },
            { chatId: 'chat-a', component: 'campaign-config', expectedRevision: 4, mutationId: 'direct-1' });
        expect(f.editor.value.mapUpdaterDirectPrompt).toBe('Latest'); expect(f.drains.size).toBe(0); expect(f.register).toHaveBeenCalledTimes(1);
    });
    it('joins the navigation/run drain and does not write merely by binding or staging an unchanged value', async () => {
        const f = fixture(); expect(f.commit).not.toHaveBeenCalled(); expect(f.drains.size).toBe(0);
        f.editor.stage({ mapUpdaterDirectPrompt: 'Before navigation' });
        await Promise.all([...f.drains].map(drain => drain()));
        expect(f.commit).toHaveBeenCalledTimes(1); expect(f.drains.size).toBe(0);
        await f.editor.save({ mapUpdaterDirectPrompt: 'Before navigation' }); expect(f.commit).toHaveBeenCalledTimes(1);
    });
    it('holds abort listeners only while edits are pending, not for every idle form rendered during a campaign', async () => {
        const f = fixture(), added = vi.spyOn(f.fence.signal, 'addEventListener'), removed = vi.spyOn(f.fence.signal, 'removeEventListener');
        expect(added).not.toHaveBeenCalled();
        f.editor.stage({ mapUpdaterDirectPrompt: 'Draft' }, 0); expect(added).toHaveBeenCalledTimes(1);
        await f.editor.flush(); expect(removed).toHaveBeenCalledTimes(1); expect(f.drains.size).toBe(0);
    });
    it('awaits acknowledgement and retains the failed envelope before applying later typing', async () => {
        const f = fixture(); let fail;
        f.commit.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        f.editor.stage({ mapUpdaterDirectPrompt: 'Original' }, 0);
        const first = f.editor.flush(); f.editor.stage({ mapUpdaterDirectPrompt: 'Later' }, 0);
        expect(f.editor.value.mapUpdaterDirectPrompt).toBe(''); fail(new Error('Lost acknowledgement'));
        await expect(first).rejects.toThrow('Lost acknowledgement'); expect(f.drains.size).toBe(1);
        await f.editor.flush();
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.commit.mock.calls[2]).toEqual([{ mapUpdaterDirectPrompt: 'Later' },
            { chatId: 'chat-a', component: 'campaign-config', expectedRevision: 5, mutationId: 'direct-2' }]);
        expect(f.editor.value.mapUpdaterDirectPrompt).toBe('Later');
    });
    it('never dispatches a previous view into a new campaign and unregisters aborted drafts', async () => {
        const f = fixture(); f.editor.stage({ mapUpdaterDirectPrompt: 'Old' }); f.navigate();
        await expect(f.editor.flush()).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(f.commit).not.toHaveBeenCalled();
        f.fence.abort(); expect(f.drains.size).toBe(0);
        await expect(f.editor.save({ mapUpdaterDirectPrompt: 'New?' })).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    });
    it('does not adopt a late acknowledgement after a same-chat reload', async () => {
        const f = fixture(); let finish;
        f.commit.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ scopeId: 'chat-a', component: 'campaign-config', revision: 5,
            value: { mapUpdaterDirectPrompt: 'Old' } }); }));
        const pending = f.editor.save({ mapUpdaterDirectPrompt: 'Old' }); f.fence.abort(); finish();
        await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(f.editor.value.mapUpdaterDirectPrompt).toBe('');
    });
    it('inspects a fresh base for a new edit burst but never rebases a staged or rejected burst', async () => {
        const f = fixture(); await f.editor.save({ mapUpdaterDirectPrompt: 'First' });
        f.externalChange(); await f.editor.save({ mapUpdaterDirectPrompt: 'Second' });
        expect(f.commit.mock.calls[1][1].expectedRevision).toBe(6);
        f.editor.stage({ mapUpdaterDirectPrompt: 'Pending' }, 0); f.externalChange();
        const reads = f.read.mock.calls.length;
        await expect(f.editor.flush()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        await expect(f.editor.flush()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(f.read).toHaveBeenCalledTimes(reads); expect(f.commit.mock.calls[2]).toEqual(f.commit.mock.calls[3]);
        f.fence.abort();
    });
    it('rejects malformed fields and acknowledgements instead of inventing saved state', async () => {
        const f = fixture();
        for (const values of [{}, { currentMemo: 'wrong owner' }, { mapUpdaterDirectLookback: 101 }, { mapUpdaterDirectPromptOpen: 'yes' },
            { mapUpdaterDirectPrompt: 'x'.repeat(100001) }]) expect(() => f.editor.stage(values)).toThrow();
        f.commit.mockResolvedValueOnce({ scopeId: 'foreign', component: 'campaign-config', revision: 5, value: { mapUpdaterDirectPrompt: 'Text' } });
        await expect(f.editor.save({ mapUpdaterDirectPrompt: 'Text' })).rejects.toThrow('Invalid map preference acknowledgement');
        expect(f.editor.value.mapUpdaterDirectPrompt).toBe(''); f.fence.abort();
    });
});

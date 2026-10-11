import { describe, expect, it, vi } from 'vitest';
import { createLocationMappingControl } from '../../../multihog/location-mapping-control.js';

function fixture() {
    let signal = new AbortController();
    const capture = vi.fn(() => ({ chat: { chatId: 'original', revision: 8 }, campaignView: { revision: 2 } }));
    const write = vi.fn(async () => ({ ok: true })), assert = vi.fn(), newMutationId = vi.fn(() => 'mapping-retry');
    const control = createLocationMappingControl({ capture, write, assert, newMutationId, getSignal: () => signal.signal });
    return { control, capture, write, assert, newMutationId, abort: () => signal.abort(),
        navigate: () => { signal.abort(); signal = new AbortController(); } };
}

describe('revisioned location mapping controls', () => {
    it('writes a bounded intent using the inspected campaign, not a catalog snapshot', async () => {
        const f = fixture(); await f.control.set(false);
        expect(f.capture).toHaveBeenCalledWith({ globalFields: [] });
        expect(f.write).toHaveBeenCalledWith([{ type: 'section-enabled', key: 'base:dungeon_reality_and_hidden_mapping', enabled: false }],
            { context: expect.objectContaining({ chat: { chatId: 'original', revision: 8 }, campaignView: { revision: 2 } }), mutationId: 'mapping-retry' });
    });
    it('retains its original mutation and review after acknowledgement loss', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('Network lost'));
        await expect(f.control.set(true)).rejects.toThrow('Network lost');
        await expect(f.control.set(false)).rejects.toThrow('Retry the pending');
        await f.control.set(true);
        expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
        expect(f.capture).toHaveBeenCalledTimes(1);
        expect(f.newMutationId).toHaveBeenCalledTimes(1);
    });
    it('requires a loaded campaign, a boolean and unchanged revisions before dispatch', async () => {
        const f = fixture(); await expect(f.control.set('true')).rejects.toThrow('explicit');
        f.capture.mockReturnValueOnce({ chat: null });
        await expect(f.control.set(true)).rejects.toThrow('Open a campaign');
        f.assert.mockImplementation(() => { throw new Error('Campaign changed'); });
        await expect(f.control.set(true)).rejects.toThrow('Campaign changed');
        expect(f.write).not.toHaveBeenCalled();
    });
    it('blocks overlap and suppresses an acknowledgement arriving after navigation', async () => {
        const f = fixture(); let resolve;
        f.write.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const pending = f.control.set(false);
        await expect(f.control.set(false)).rejects.toThrow('non-overlapping');
        f.navigate(); resolve({ ok: true });
        expect(await pending).toMatchObject({ detached: true });
        f.capture.mockReturnValue({ chat: { chatId: 'new', revision: 1 }, campaignView: { revision: 1 } });
        await f.control.set(true);
        expect(f.write.mock.calls[1][1].context.chat.chatId).toBe('new');
    });
    it('marks late failures detached and permits a fresh explicit action in the next view', async () => {
        const f = fixture(); let reject;
        f.write.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
        const pending = f.control.set(true);
        f.navigate(); reject(new Error('Disconnected'));
        await expect(pending).rejects.toMatchObject({ detached: true });
        await f.control.set(false);
        expect(f.capture).toHaveBeenCalledTimes(2);
    });
});

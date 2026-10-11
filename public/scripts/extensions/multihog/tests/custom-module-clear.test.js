import { describe, expect, it, vi } from 'vitest';
import { inspectCustomModuleClear } from '../../../multihog/custom-module-clear.js';
const id = 'a7047b2d-8bb8-49b4-bd74-419a15d0c876';
function fixture() {
    const signal = new AbortController(), write = vi.fn(async () => ({ ok: true })), assert = vi.fn();
    const context = { chat: { chatId: 'original', revision: 8 }, campaignView: { revision: 2 }, trackerView: { revision: 6 },
        globalView: { revision: 4, value: { trackerModuleDatabase: [{ id, tag: 'COURAGE' }] } } };
    return { signal, write, assert, context, options: { write, assert, read: vi.fn(), capture: () => structuredClone(context),
        signal: signal.signal, newMutationId: () => 'clear-retry' } };
}
describe('explicit inspected module clearing', () => {
    it('captures only identities and revisions, never catalog or memo payloads', async () => {
        const f = fixture(), review = inspectCustomModuleClear(f.options);
        expect(review.count).toBe(1);
        f.context.globalView.value.trackerModuleDatabase.push({ id: 'new' });
        await review.submit();
        expect(f.write).toHaveBeenCalledWith([id], { context: expect.objectContaining({ trackerView: { revision: 6 },
            chat: { chatId: 'original', revision: 8 } }), mutationId: 'clear-retry' });
    });
    it('requires a loaded campaign and refuses missing or duplicate UUIDs', () => {
        const f = fixture(); f.context.chat = null;
        expect(() => inspectCustomModuleClear(f.options)).toThrow('Open a campaign');
        f.context.chat = { chatId: 'original' }; f.context.globalView.value.trackerModuleDatabase.push({ id });
        expect(() => inspectCustomModuleClear(f.options)).toThrow('unique immutable UUID');
    });
    it('lost acknowledgement retries the same inspected UUID list and mutation', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('Network lost'));
        const review = inspectCustomModuleClear(f.options);
        await expect(review.submit()).rejects.toThrow('Network lost'); await review.submit();
        expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
        await expect(review.submit()).rejects.toThrow('no longer writable');
    });
    it('stale revisions and cancelled navigation cannot dispatch', async () => {
        const f = fixture(), review = inspectCustomModuleClear(f.options);
        f.assert.mockImplementation(() => { throw new Error('Tracker changed'); });
        await expect(review.submit()).rejects.toThrow('Tracker changed'); expect(f.write).not.toHaveBeenCalled();
        f.signal.abort(); await expect(review.submit()).rejects.toThrow('no longer writable');
    });
    it('overlap is blocked and a late acknowledgement cannot publish into a new view', async () => {
        const f = fixture(); let resolve;
        f.write.mockImplementation(() => new Promise(done => { resolve = done; }));
        const review = inspectCustomModuleClear(f.options), pending = review.submit();
        await expect(review.submit()).rejects.toThrow('no longer writable');
        f.signal.abort(); resolve({ ok: true });
        expect(await pending).toMatchObject({ detached: true });
    });
});

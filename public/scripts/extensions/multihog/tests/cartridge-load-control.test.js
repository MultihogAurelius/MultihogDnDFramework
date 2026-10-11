import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { inspectCartridgeLoad } from '../../../multihog/cartridge-load-control.js';

function fixture() {
    const controller = new AbortController(), write = vi.fn(async () => ({ ok: true })), assert = vi.fn();
    const context = { chat: { chatId: 'original', revision: 8 }, campaignView: { revision: 3 },
        globalView: { revision: 2, value: { gameCartridges: [{ id: 'stored' }] } } };
    return { controller, write, assert, context, options: { capture: () => structuredClone(context), write, assert,
        signal: controller.signal, newMutationId: () => 'retry-load' } };
}
describe('inspected cartridge loading', () => {
    it('submits only stored identity and selected groups with original revisions', async () => {
        const f = fixture(), review = inspectCartridgeLoad('stored', f.options);
        await review.submit(['stateTracker']);
        expect(f.write).toHaveBeenCalledWith('stored', ['stateTracker'], { context: expect.objectContaining({ chat: { chatId: 'original', revision: 8 } }), mutationId: 'retry-load' });
        await expect(review.submit(['stateTracker'])).rejects.toThrow('no longer writable');
    });
    it('retains receipt and original selection after acknowledgement loss', async () => {
        const f = fixture(), review = inspectCartridgeLoad('stored', f.options);
        f.write.mockRejectedValueOnce(new Error('Network lost'));
        await expect(review.submit(['cyoa'])).rejects.toThrow('Network lost');
        await expect(review.submit(['portraits'])).rejects.toThrow('Retry the original');
        await review.submit(['cyoa']);
        expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    });
    it('rejects missing identity, unloaded campaigns, stale views and cancellation', async () => {
        const f = fixture(); expect(() => inspectCartridgeLoad('missing', f.options)).toThrow('no longer exists');
        const review = inspectCartridgeLoad('stored', f.options); f.assert.mockImplementation(() => { throw new Error('Stale'); });
        await expect(review.submit(['cyoa'])).rejects.toThrow('Stale');
        f.controller.abort(); await expect(review.submit(['cyoa'])).rejects.toThrow('no longer writable');
        expect(f.write).not.toHaveBeenCalled();
        f.context.chat = null; expect(() => inspectCartridgeLoad('__stock__', f.options)).toThrow('Open a campaign');
    });
    it('blocks overlap and suppresses a late acknowledgement after navigation', async () => {
        const f = fixture(); let resolve; f.write.mockImplementation(() => new Promise(done => { resolve = done; }));
        const review = inspectCartridgeLoad('stored', f.options), pending = review.submit(['cyoa']);
        await expect(review.submit(['cyoa'])).rejects.toThrow('no longer writable');
        f.controller.abort(); resolve({ ok: true }); expect(await pending).toMatchObject({ detached: true });
    });
    it('loads without whole-settings writes or delayed popup binding', () => {
        const source = readFileSync(new URL('../game-cartridges.js', import.meta.url), 'utf8');
        const load = source.slice(source.indexOf('export async function loadCartridge('), source.indexOf('export async function deleteCartridgeWithConfirm'));
        expect(load).toContain('await review.submit(');
        expect(load).not.toMatch(/getSettings\(|saveSettingsFields\(|applyCartridgePayloadKeys\(|setTimeout\(/);
    });
});

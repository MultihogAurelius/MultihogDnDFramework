import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { inspectCartridgeOperation } from '../../../multihog/cartridge-library-control.js';

function fixture() {
    const abort = new AbortController(), write = vi.fn(async () => ({ ok: true })), assert = vi.fn();
    const context = { chat: { chatId: 'original', revision: 8 }, campaignView: { revision: 3 },
        globalView: { revision: 2, value: { gameCartridges: [{ id: 'stored' }] } } };
    return { abort, write, assert, context, options: { capture: () => structuredClone(context), write, assert,
        signal: abort.signal, newMutationId: () => 'library-retry' } };
}
describe('inspected cartridge library operations', () => {
    it('captures original source revisions and sends no current configuration snapshot', async () => {
        const f = fixture(), review = inspectCartridgeOperation('create', null, f.options);
        await review.submit({ metadata: { name: 'Rules', description: '', icon: 'G' } });
        expect(f.write).toHaveBeenCalledWith({ type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } },
            { context: expect.objectContaining({ chat: { chatId: 'original', revision: 8 } }), mutationId: 'library-retry' });
        await expect(review.submit()).rejects.toThrow('no longer writable');
    });
    it('binds target identity and retains the same reviewed operation on retry', async () => {
        const f = fixture(), review = inspectCartridgeOperation('metadata', 'stored', f.options);
        const values = { metadata: { name: 'Rules', description: '', icon: 'G' } };
        f.write.mockRejectedValueOnce(new Error('Disconnected'));
        await expect(review.submit(values)).rejects.toThrow('Disconnected');
        await expect(review.submit({ metadata: { ...values.metadata, name: 'Other' } })).rejects.toThrow('Retry the original');
        await review.submit(values); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
        expect(f.write.mock.calls[0][0].cartridgeId).toBe('stored');
    });
    it('rejects missing targets, stale reviews, cancelled navigation and overlap', async () => {
        const f = fixture(); expect(() => inspectCartridgeOperation('delete', 'missing', f.options)).toThrow('no longer exists');
        const review = inspectCartridgeOperation('update', 'stored', f.options);
        f.assert.mockImplementationOnce(() => { throw new Error('Stale'); });
        await expect(review.submit()).rejects.toThrow('Stale'); expect(f.write).not.toHaveBeenCalled();
        let resolve; f.write.mockImplementation(() => new Promise(done => { resolve = done; }));
        const pending = review.submit(); await expect(review.submit()).rejects.toThrow('no longer writable');
        f.abort.abort(); resolve({ ok: true }); expect(await pending).toMatchObject({ detached: true });
    });
    it('uses acknowledged IDs and direct popup bindings, never facade/catalog mutation', () => {
        const source = readFileSync(new URL('../game-cartridges.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/getSettings\(|saveGlobalFields|saveSettingsFields|persistCartridgeLibrary|data-index|Date\.now\(\)\.toString\(\)|SillyTavern\.getContext/);
        const manager = source.slice(source.indexOf('export async function openManageGameCartridges'));
        expect(manager).toContain('data-id="${escapeHtml(c.id)}"');
        expect(manager).toContain('await deleteCartridgeWithConfirm(cartridge)');
        expect(manager).toContain('await updateCartridgeFromCurrent(cartridge, review)');
        expect(manager).not.toContain('setTimeout(');
    });
});

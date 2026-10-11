import { describe, expect, it, vi } from 'vitest';
import { inspectCustomModuleImport } from '../../../multihog/custom-module-import.js';
const id = 'a7047b2d-8bb8-49b4-bd74-419a15d0c876';
const serialize = modules => JSON.stringify({ format: 'multihog-custom-module', modules });
function fixture(chat = true) {
    const signal = new AbortController(), write = vi.fn(async () => ({ ok: true })), assert = vi.fn();
    const context = { chat: chat ? { chatId: 'original', revision: 8 } : null, campaignView: { revision: 2 },
        globalView: { revision: 4, value: { trackerModuleDatabase: [{ id, tag: 'COURAGE', template: 'Retained template', scope: 'global', globalEnabled: false }] } } };
    return { signal, write, assert, context, options: { write, assert, capture: () => structuredClone(context), signal: signal.signal,
        read: () => ({ scopeId: 'original', revision: 2, value: { modulePageSizes: { COURAGE: 7 } } }), newMutationId: () => 'import-retry' } };
}
describe('captured atomic module imports', () => {
    it('overwrites UUID-owned definitions without importing identities or activation', async () => {
        const f = fixture(), review = inspectCustomModuleImport(serialize([{ tag: 'courage', label: 'New label', id: 'exported-id', enabled: true }]), f.options);
        expect(review.conflicts).toEqual(['COURAGE']);
        const result = await review.submit(true);
        expect(result.count).toBe(1);
        expect(f.write).toHaveBeenCalledWith([{ type: 'edit', moduleId: id, field: { tag: 'COURAGE', label: 'New label', icon: '📄',
            prompt: '', template: 'Retained template' }, pageSize: 7 }], { context: expect.any(Object), mutationId: 'import-retry' });
    });
    it('skips conflicts and creates only new scoped definitions in one request', async () => {
        const f = fixture(), review = inspectCustomModuleImport(serialize([{ tag: 'COURAGE' }, { tag: 'LUCK', template: 'Luck' }]), f.options);
        expect((await review.submit(false)).count).toBe(1);
        expect(f.write.mock.calls[0][0]).toEqual([{ type: 'create', field: { tag: 'LUCK', label: 'LUCK', icon: '📄', prompt: '', template: 'Luck' }, scope: 'chat', enabled: true }]);
        const global = fixture(false);
        await inspectCustomModuleImport(serialize([{ tag: 'LUCK' }]), global.options).submit();
        expect(global.write.mock.calls[0][0][0].scope).toBe('global');
    });
    it('rejects malformed, duplicate and stock tags without silently dropping rows', () => {
        for (const modules of [[{ tag: 'COURAGE' }, null], [{ tag: 'COURAGE' }, { tag: 'courage' }], [{ tag: 'CHARACTER' }], [{ tag: 'bad<tag>' }], [{ tag: 'LUCK', prompt: {} }]]) {
            expect(() => inspectCustomModuleImport(serialize(modules), fixture().options)).toThrow();
        }
    });
    it('stale and navigated confirmation contexts cannot write', async () => {
        const f = fixture(), review = inspectCustomModuleImport(serialize([{ tag: 'LUCK' }]), f.options);
        f.assert.mockImplementation(() => { throw new Error('Revision changed'); });
        await expect(review.submit()).rejects.toThrow('Revision changed'); expect(f.write).not.toHaveBeenCalled();
        const nav = fixture(), cancelled = inspectCustomModuleImport(serialize([{ tag: 'LUCK' }]), nav.options);
        nav.signal.abort(); await expect(cancelled.submit()).rejects.toThrow('no longer writable');
        expect(nav.write).not.toHaveBeenCalled();
    });
    it('retries an acknowledgement loss with the same batch and mutation ID', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('Network lost'));
        const review = inspectCustomModuleImport(serialize([{ tag: 'LUCK' }]), f.options);
        await expect(review.submit(false)).rejects.toThrow('Network lost');
        await expect(review.submit(true)).rejects.toThrow('original pending import');
        await review.submit(false);
        expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    });
    it('all skipped definitions cause no write', async () => {
        const f = fixture();
        expect(await inspectCustomModuleImport(serialize([{ tag: 'COURAGE' }]), f.options).submit(false)).toEqual({ count: 0 });
        expect(f.write).not.toHaveBeenCalled();
    });
});

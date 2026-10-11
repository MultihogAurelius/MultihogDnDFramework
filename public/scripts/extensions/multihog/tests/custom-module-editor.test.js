import { describe, expect, it, vi } from 'vitest';
import { createCustomModuleEditor } from '../../../multihog/custom-module-editor.js';

const id = 'a7047b2d-8bb8-49b4-bd74-419a15d0c876';
function fixture() {
    const signal = new AbortController();
    const context = { chat: { chatId: 'original', revision: 8 }, globalView: { revision: 4,
        value: { trackerModuleDatabase: [{ id, tag: 'COURAGE', label: 'Courage', unknown: { retained: true } }] } },
    campaignView: { revision: 2 } };
    const write = vi.fn(async () => ({ ok: true, chatId: 'original', affectedModuleIds: [id] }));
    const assert = vi.fn();
    return { signal, context, write, assert, options: { capture: () => structuredClone(context), assert,
        read: vi.fn(), write, signal: signal.signal, newMutationId: () => 'same-mutation' } };
}
describe('inspected immutable custom-module editor', () => {
    it('captures UUID/context and snapshots the submitted values before yielding', async () => {
        const f = fixture(), editor = createCustomModuleEditor(id, f.options);
        const operation = { type: 'edit', moduleId: id, field: { tag: 'COURAGE', label: 'Original' }, pageSize: 5 };
        const pending = editor.submit(operation); operation.field.label = 'Later';
        await pending;
        expect(f.write).toHaveBeenCalledWith([{ ...operation, field: { tag: 'COURAGE', label: 'Original' } }],
            { context: expect.objectContaining({ chat: { chatId: 'original', revision: 8 }, viewSignal: f.signal.signal }), mutationId: 'same-mutation' });
        await expect(editor.submit(operation)).rejects.toThrow('no longer writable');
    });
    it('unknown UUIDs and substituted operation targets fail without a request', async () => {
        const f = fixture();
        expect(() => createCustomModuleEditor('unknown', f.options)).toThrow('UUID is unavailable');
        await expect(createCustomModuleEditor(id, f.options).submit({ type: 'delete', moduleId: 'other' })).rejects.toThrow('inspected module UUID');
        expect(f.write).not.toHaveBeenCalled();
    });
    it('lost acknowledgement retries the original mutation and rejects changed pending intent', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('Network lost'));
        const editor = createCustomModuleEditor(id, f.options), operation = { type: 'enabled', moduleId: id, enabled: false };
        await expect(editor.submit(operation)).rejects.toThrow('Network lost');
        await expect(editor.submit({ ...operation, enabled: true })).rejects.toThrow('original pending module change');
        await editor.submit(operation);
        expect(f.write.mock.calls.map(call => call[1].mutationId)).toEqual(['same-mutation', 'same-mutation']);
    });
    it('navigation cancels dispatch, fences late acknowledgement and prevents overlapping approvals', async () => {
        const f = fixture(); let resolve;
        f.write.mockImplementation(() => new Promise(done => { resolve = done; }));
        const editor = createCustomModuleEditor(id, f.options), operation = { type: 'delete', moduleId: id };
        const pending = editor.submit(operation);
        await expect(editor.submit(operation)).rejects.toThrow('no longer writable');
        f.signal.abort(); resolve({ chatId: 'original' });
        expect(await pending).toMatchObject({ detached: true });
        const cancelled = fixture(); cancelled.signal.abort();
        await expect(createCustomModuleEditor(id, cancelled.options).submit(operation)).rejects.toThrow('no longer writable');
        expect(cancelled.write).not.toHaveBeenCalled();
    });
    it('stale inspected revisions fail before dispatch', async () => {
        const f = fixture(); f.assert.mockImplementation(() => { throw new Error('Revision changed'); });
        await expect(createCustomModuleEditor(id, f.options).submit({ type: 'delete', moduleId: id })).rejects.toThrow('Revision changed');
        expect(f.write).not.toHaveBeenCalled();
    });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ view: null, commit: vi.fn(), readBytes: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => structuredClone(services.view), commitNpcLibraryOperations: services.commit }));
vi.mock('../npc-library.js', () => ({ fetchSrcAsDataUrl: services.readBytes }));
import { createNpcLibraryEditor } from '../../../multihog/npc-library-editor.js';

describe('inspected immutable NPC library editors', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.view = { revision: 3, value: { npcLibrary: [{ id: 'record-id', name: 'Sera', content: 'Captain', keys: ['Sera'] }] } };
        services.commit.mockImplementation(async (operations, options) => {
            expect(options.expectedRevision).toBe(services.view.revision);
            const record = operations[0].op === 'delete' ? null : { ...services.view.value.npcLibrary[0], ...operations[0] };
            services.view = { revision: options.expectedRevision + 1, value: { npcLibrary: record ? [record] : [] } };
            return { revision: services.view.revision, records: [record] };
        });
    });
    it('saves at its inspected revision, advances only after acknowledgement and returns detached records', async () => {
        const editor = createNpcLibraryEditor('record-id');
        const before = editor.read(); before.content = 'Local mutation';
        expect(editor.read().content).toBe('Captain');
        await editor.save({ content: 'Admiral' });
        await editor.save({ notes: 'Retained' });
        expect(services.commit.mock.calls.map(call => call[1].expectedRevision)).toEqual([3, 4]);
        expect(services.commit.mock.calls[1][0][0]).toMatchObject({ id: 'record-id', content: 'Admiral', notes: 'Retained' });
    });
    it('cannot overwrite a concurrent change by fetching a newer revision at save time', async () => {
        const editor = createNpcLibraryEditor('record-id');
        services.view.revision++;
        services.view.value.npcLibrary[0].content = 'Concurrent edit';
        await expect(editor.save({ content: 'Stale text' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        await expect(editor.remove()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('rejects a stale list selection or missing immutable record before opening an editor', () => {
        expect(() => createNpcLibraryEditor('record-id', { expectedRevision: 2 })).toThrow('inspected');
        expect(() => createNpcLibraryEditor('missing')).toThrow('inspected');
    });
    it('checks the original revision again after asynchronous portrait reads and prevents double submissions', async () => {
        let release;
        services.readBytes.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const editor = createNpcLibraryEditor('record-id');
        const saving = editor.save({ portraitSrc: '/image.png' });
        await expect(editor.save({ content: 'Other edit' })).rejects.toThrow('already');
        services.view.revision++;
        release('data:image/png;base64,AQID');
        await expect(saving).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('retains the exact pending mutation after a lost acknowledgement and rejects a different edit', async () => {
        const editor = createNpcLibraryEditor('record-id');
        services.commit.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        await expect(editor.save({ content: 'Admiral' })).rejects.toThrow('Lost acknowledgement');
        await expect(editor.save({ content: 'Different' })).rejects.toThrow('pending');
        await editor.save({ content: 'Admiral' });
        expect(services.commit.mock.calls[1]).toEqual(services.commit.mock.calls[0]);
        expect(editor.read().content).toBe('Admiral');
    });
    it('deletes the inspected immutable record without an independent media write', async () => {
        const editor = createNpcLibraryEditor('record-id');
        expect(await editor.remove()).toBeNull();
        expect(services.commit.mock.calls[0][0]).toEqual([{ op: 'delete', id: 'record-id' }]);
        await expect(editor.remove()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
});

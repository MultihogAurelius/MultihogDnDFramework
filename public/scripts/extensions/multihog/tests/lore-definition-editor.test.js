import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn(), flushStateSaves: vi.fn(), commitLoreDefinitionValue: vi.fn(), registerStateSaveDrain: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn(), getChatViewSignal: vi.fn() }));
import { createLoreDefinitionEditor, readLoreDefinitionView } from '../../../multihog/lore-definition-editor.js';
import { prepareLoreDefinitionOperation } from '../../../multihog/lore-definition-contract.js';

function fixture() {
    const fence = new AbortController(), unregister = vi.fn(), register = vi.fn(() => unregister);
    const write = vi.fn().mockResolvedValue({ revision: 4 });
    const editor = createLoreDefinitionEditor({ read: () => ({ revision: 3 }), flush: async () => {}, signal: () => fence.signal,
        write, register, mutationId: () => 'same-mutation' });
    return { editor, fence, write, register, unregister };
}
const create = { type: 'custom-create' };
describe('revision-bound category editor', () => {
    it('retains exactly the failed intent for retry and drains without duplicating it', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
        await expect(f.editor.submit(create, 3)).rejects.toThrow('lost acknowledgement');
        await expect(f.editor.submit({ type: 'stock-reset', id: 'npc' }, 3)).rejects.toThrow('pending');
        await f.register.mock.calls[0][0]();
        expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
        expect(f.editor.hasPending()).toBe(false); expect(f.unregister).toHaveBeenCalledOnce();
    });
    it('does not dispatch from a changed view or advance a stale rendered revision', async () => {
        const f = fixture();
        await expect(f.editor.submit(create, 2)).rejects.toThrow('displayed'); expect(f.write).not.toHaveBeenCalled();
        f.fence.abort();
        await expect(f.editor.submit(create, 3)).rejects.toThrow('displayed'); expect(f.write).not.toHaveBeenCalled();
    });
    it('blocks overlapping edits and marks an acknowledgement detached after navigation', async () => {
        const f = fixture(); let release; f.write.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const pending = f.editor.submit(create, 3); await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        await expect(f.editor.submit(create, 3)).rejects.toThrow('Wait');
        f.fence.abort(); release({ revision: 4 });
        expect(await pending).toMatchObject({ detached: true });
    });
    it('reads only declared owning fields and refuses campaign rows from another chat', () => {
        const read = vi.fn(component => ({ scopeId: component === 'tracker' ? 'wrong' : 'chat', revision: 3, value: {} }));
        expect(() => readLoreDefinitionView({ read, identity: () => ({ state: 'loaded', chatId: 'chat' }) })).toThrow('campaign changed');
        expect(read.mock.calls[0][1].fields).not.toContain('memo');
    });
    it('enforces reserved codes and byte/slot/count limits without mutating input', () => {
        const input = { routerCustomTags: [{ tag: 'SHIPS', instruction: 'Kept', unknown: { retained: true } }] };
        expect(() => prepareLoreDefinitionOperation(input, { type: 'custom-set', id: 'SHIPS', field: 'tag', value: 'NPC' })).toThrow('already');
        expect(() => prepareLoreDefinitionOperation(input, { type: 'custom-set', id: 'SHIPS', field: 'instruction', value: 'x'.repeat(262145) })).toThrow();
        expect(() => prepareLoreDefinitionOperation(input, { type: 'custom-set', id: 'SHIPS', field: 'format', value: 'A|B| ' })).toThrow();
        const changed = prepareLoreDefinitionOperation(input, { type: 'custom-set', id: 'SHIPS', field: 'instruction', value: 'Changed' });
        expect(changed.value[0].unknown).toEqual({ retained: true }); expect(input.routerCustomTags[0].instruction).toBe('Kept');
        const full = { routerCustomTags: Array.from({ length: 64 }, (_, i) => ({ tag: `TAG_${i}` })) };
        expect(() => prepareLoreDefinitionOperation(full, create)).toThrow('64');
    });
});

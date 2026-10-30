import { expect, it, vi } from 'vitest';
vi.mock('../src/state/sqlite-state-store.js', () => ({ commitNpcRelationshipValue: vi.fn(), flushStateSaves: vi.fn(), registerStateSaveDrain: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn(), getChatViewSignal: vi.fn() }));
import { createNpcRelationshipEditor } from '../../../multihog/npc-relationship-editor.js';

async function fixture() {
    const target = { state: 'loaded', chatId: 'chat', revision: 7, loadToken: 'token' }, fence = new AbortController(), unregister = vi.fn();
    const inspection = { chatId: 'chat', chatRevision: 7, entryId: 'NPC:3', entryRevision: 1, scopeId: 'chat', scopeRevision: 1, campaignRevision: 2, trackerRevision: 3, max: 150 };
    const view = { inspection, relationship: { friendship: 0, affection: 2 }, log: [] };
    const read = vi.fn(async () => structuredClone(view)), register = vi.fn(() => unregister), write = vi.fn(async request => ({
        inspection: { ...request.inspection, trackerRevision: 4 }, value: { npcRelationshipValues: { 'NPC:3': { friendship: 25, affection: 2 } }, npcRelationshipLog: {} } }));
    const editor = await createNpcRelationshipEditor('NPC:3', { identity: () => target, signal: () => fence.signal, read, write,
        flush: async () => {}, register, mutationId: () => 'same-mutation' });
    return { editor, target, fence, read, write, register, unregister, inspection };
}
const change = { type: 'set', field: 'friendship', value: 25 };
it('captures immutable NPC/revision identity and exposes detached presentation values only', async () => {
    const f = await fixture(), detached = f.editor.relationship; detached.friendship = 999;
    expect(f.editor.relationship.friendship).toBe(0); expect(f.read).toHaveBeenCalledWith({ chatId: 'chat', expectedRevision: 7, loadToken: 'token', entryId: 'NPC:3' });
    await f.editor.save(change);
    expect(f.write).toHaveBeenCalledWith({ inspection: f.inspection, operation: change, loadToken: 'token', mutationId: 'same-mutation' });
    expect(f.editor.relationship).toEqual({ friendship: 25, affection: 2 }); expect(f.unregister).toHaveBeenCalledOnce();
});
it('retries the exact uncertain operation through the navigation drain and rejects a different edit', async () => {
    const f = await fixture(); f.write.mockRejectedValueOnce(new Error('lost ack'));
    await expect(f.editor.save(change)).rejects.toThrow('lost ack');
    await expect(f.editor.save({ ...change, value: 26 })).rejects.toThrow('pending');
    await f.register.mock.calls[0][0](); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    expect(f.editor.hasPending).toBe(false);
});
it('cannot dispatch after navigation and returns detached after an already dispatched acknowledgement', async () => {
    const f = await fixture(); f.fence.abort(); await expect(f.editor.save(change)).rejects.toThrow('changed'); expect(f.write).not.toHaveBeenCalled();
    const g = await fixture(); let release; g.write.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const saving = g.editor.save(change); await vi.waitFor(() => expect(g.write).toHaveBeenCalledOnce());
    await expect(g.editor.save(change)).rejects.toThrow('Wait'); g.target.chatId = 'other';
    release({ inspection: g.inspection, value: { npcRelationshipValues: {} } });
    expect(await saving).toMatchObject({ detached: true });
});
it('rejects invalid operations without registering a drain or writing', async () => {
    const f = await fixture();
    for (const operation of [{ ...change, value: 151 }, { ...change, value: 1.5 }, { type: 'clear-log', value: {} }, { ...change, field: 'name' }]) {
        await expect(f.editor.save(operation)).rejects.toThrow('bounded');
    }
    expect(f.write).not.toHaveBeenCalled(); expect(f.register).not.toHaveBeenCalled();
});

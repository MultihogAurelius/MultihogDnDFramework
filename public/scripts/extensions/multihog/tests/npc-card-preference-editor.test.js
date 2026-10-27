import { expect, it, vi } from 'vitest';
import { createNpcCardPreferenceEditor } from '../../../multihog/npc-card-preference-editor.js';
import { NPC_CARD_DEFAULTS, validateNpcCardChanges } from '../../../multihog/npc-card-preferences.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
function fixture() {
    const fence = new AbortController(), context = { chat: { chatId: 'original', revision: 4 }, globalView: { revision: 1 }, campaignView: { revision: 2 }, trackerView: { revision: 3 } };
    const write = vi.fn(async () => ({ ok: true })), assert = vi.fn(), inspect = vi.fn(async () => ({ chatId: 'original', chatRevision: 4,
        revisions: { 'global-config': 1, 'campaign-config': 2, tracker: 3 }, preferences: { ...NPC_CARD_DEFAULTS } }));
    return { fence, context, write, assert, inspect, options: { signal: fence.signal, flush: vi.fn(async () => {}), capture: () => context, assert, inspect, write, mutationId: () => 'same-card-mutation' } };
}
it('keeps explicit NPC/card defaults aligned with factory settings and rejects foreign fields', () => {
    const factory = buildDefaultSettings(); for (const [key, value] of Object.entries(NPC_CARD_DEFAULTS)) expect(factory[key]).toBe(value);
    expect(() => validateNpcCardChanges({ currentMemo: 'wrong authority' })).toThrow();
});
it('retains the exact failed envelope and refuses a different intent until the retry resolves', async () => {
    const f = fixture(), editor = await createNpcCardPreferenceEditor(f.options), values = { npcMajorWords: 350, npcRelationshipBars: true };
    f.write.mockRejectedValueOnce(new Error('lost acknowledgement')); await expect(editor.save(values)).rejects.toThrow('lost acknowledgement');
    expect(editor.pending).toEqual(values); await expect(editor.save({ npcMajorWords: 400 })).rejects.toThrow('Retry the pending');
    await editor.save(values); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    expect(f.write.mock.calls[0][1]).toMatchObject({ context: f.context, mutationId: 'same-card-mutation' });
});
it('checks inspected revisions, aborts detached saves and suppresses a late result after navigation', async () => {
    const bad = fixture(); bad.inspect.mockResolvedValue({ chatId: 'wrong' }); await expect(createNpcCardPreferenceEditor(bad.options)).rejects.toThrow('revisions');
    const f = fixture(), editor = await createNpcCardPreferenceEditor(f.options); f.fence.abort(); await expect(editor.save({ npcMajorWords: 400 })).rejects.toThrow('changed'); expect(f.write).not.toHaveBeenCalled();
    const late = fixture(), other = await createNpcCardPreferenceEditor(late.options); let finish;
    late.write.mockImplementation(() => new Promise(resolve => { finish = resolve; })); const task = other.save({ npcMajorWords: 400 });
    late.fence.abort(); finish({ ok: true }); expect(await task).toMatchObject({ detached: true });
});

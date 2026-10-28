import { expect, it, vi } from 'vitest';
import { createRelationshipPreferenceControl } from '../../../multihog/relationship-preference-control.js';
import { RELATIONSHIP_PREFERENCE_FIELDS, validateRelationshipPreferences } from '../../../multihog/relationship-preferences.js';

function fixture() {
    const fence = new AbortController(), chat = { state: 'loaded', chatId: 'original' };
    let revision = 3;
    const values = { npcRelationshipUpdateMode: 'state_tracker', npcRelationshipStateTrackerPrompt: 'Custom {{max}}', npcRelationshipMaxDefault: 150 };
    const read = vi.fn((component, options) => component === 'tracker' ? { scopeId: chat.chatId, revision: 2, value: { npcRelationshipMax: 250 } }
        : { scopeId: 'current', revision, value: Object.fromEntries(options.fields.map(key => [key, values[key]])) });
    const write = vi.fn(async () => {}), flush = vi.fn(async () => {});
    return { chat, fence, values, read, write, flush, changeRevision() { revision++; },
        options: { identity: () => chat, signal: () => fence.signal, read, write, flush } };
}
it('reads only acknowledged owning fields and the current campaign range after draining pending changes', async () => {
    const f = fixture(); f.flush.mockImplementation(async () => { expect(f.read).not.toHaveBeenCalled(); });
    const editor = await createRelationshipPreferenceControl(f.options);
    expect(editor.values).toEqual({ npcRelationshipUpdateMode: 'state_tracker', npcRelationshipStateTrackerPrompt: 'Custom {{max}}' });
    expect(Object.isFrozen(editor.values)).toBe(true); expect(editor.builtInPrompt).toContain('-250 through +250');
    expect(f.read.mock.calls).toEqual([
        ['global-config', { fields: [...RELATIONSHIP_PREFERENCE_FIELDS, 'npcRelationshipMaxDefault'] }],
        ['tracker', { chatId: 'original', fields: ['npcRelationshipMax'] }],
    ]);
    const changes = { npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'Literal {{max}} & {{user}}' };
    await editor.save(changes);
    expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', changes, { chatId: 'original', signal: f.fence.signal });
    expect(editor.pending).toBeNull(); expect(f.values.npcRelationshipUpdateMode).toBe('state_tracker');
});
it('global relationship settings work without a loaded campaign and use the new-chat range', async () => {
    const f = fixture(); f.chat.state = 'unloaded'; f.chat.chatId = null;
    const editor = await createRelationshipPreferenceControl(f.options); expect(editor.builtInPrompt).toContain('-150 through +150');
    expect(f.read).toHaveBeenCalledTimes(1); await editor.save(editor.values);
    expect(f.write.mock.calls[0][2].chatId).toBe('');
});
it('an uncertain save retries the identical immutable fields instead of adopting a second edit', async () => {
    const f = fixture(), editor = await createRelationshipPreferenceControl(f.options);
    f.write.mockRejectedValueOnce(new Error('Lost acknowledgement'));
    const changes = { npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'Keep this literal' };
    await expect(editor.save(changes)).rejects.toThrow('Lost acknowledgement');
    expect(Object.isFrozen(editor.pending)).toBe(true);
    await expect(editor.save({ ...changes, npcRelationshipStateTrackerPrompt: 'Other' })).rejects.toThrow('Retry the pending');
    f.changeRevision(); await editor.save({ ...changes });
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    await expect(editor.save(changes)).rejects.toThrow('Reopen');
});
it('rejects a changed configuration before dispatch and invalid values before staging', async () => {
    const f = fixture(), editor = await createRelationshipPreferenceControl(f.options);
    for (const changes of [{ ...editor.values, extra: true }, { ...editor.values, npcRelationshipUpdateMode: 'unknown' },
        { ...editor.values, npcRelationshipStateTrackerPrompt: 'x'.repeat(256 * 1024 + 1) }, { npcRelationshipUpdateMode: 'regex' }]) {
        expect(() => validateRelationshipPreferences(changes)).toThrow('valid relationship');
        await expect(editor.save(changes)).rejects.toThrow('valid relationship');
    }
    f.changeRevision(); await expect(editor.save(editor.values)).rejects.toThrow('while the dialog was open');
    expect(f.write).not.toHaveBeenCalled(); expect(editor.pending).toBeNull();
});
it('navigation before inspection or dispatch prevents writes, while a late acknowledgement is detached', async () => {
    const before = fixture(); before.flush.mockImplementation(async () => before.fence.abort());
    await expect(createRelationshipPreferenceControl(before.options)).rejects.toThrow('view changed'); expect(before.read).not.toHaveBeenCalled();
    const dispatch = fixture(), editor = await createRelationshipPreferenceControl(dispatch.options); dispatch.chat.chatId = 'other';
    await expect(editor.save(editor.values)).rejects.toThrow('view changed'); expect(dispatch.write).not.toHaveBeenCalled();
    const late = fixture(), lateEditor = await createRelationshipPreferenceControl(late.options);
    late.write.mockImplementation(async () => late.fence.abort()); expect(await lateEditor.save(lateEditor.values)).toEqual({ detached: true });
});
it('rejects mismatched loaded authorities and concurrent saves', async () => {
    const invalid = fixture(); invalid.read.mockReturnValue({ scopeId: 'foreign', revision: 2, value: invalid.values });
    await expect(createRelationshipPreferenceControl(invalid.options)).rejects.toThrow('not loaded');
    const range = fixture(); range.read.mockImplementation((component) => ({ scopeId: component === 'tracker' ? 'other' : 'current', revision: 3, value: range.values }));
    await expect(createRelationshipPreferenceControl(range.options)).rejects.toThrow('campaign changed');
    const f = fixture(), editor = await createRelationshipPreferenceControl(f.options); let finish;
    f.write.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const saving = editor.save(editor.values); await expect(editor.save(editor.values)).rejects.toThrow('view changed'); finish(); await saving;
});

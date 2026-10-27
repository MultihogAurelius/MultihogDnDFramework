import { expect, it, vi } from 'vitest';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { createConnectionPreferences, readConnectionPreferences } from '../../../multihog/connection-preferences.js';
import { CONNECTION_PREFERENCE_FIELDS } from '../../../multihog/connection-preferences-contract.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
function fixture() {
    let revision = 2, values = Object.fromEntries(CONNECTION_PREFERENCE_FIELDS.map(key => [key, buildDefaultSettings()[key]])), sequence = 0, lost = false;
    const fence = new AbortController(), receipts = new Map();
    const read = vi.fn((_component, options) => ({ scopeId: 'current', component: 'global-config', revision,
        value: Object.fromEntries(options.fields.map(key => [key, values[key]])) }));
    const write = vi.fn(async (changes, options) => {
        if (!receipts.has(options.mutationId)) receipts.set(options.mutationId, { scopeId: 'current', component: 'global-config', revision: revision + 1, value: { ...values, ...changes } });
        if (lost) { lost = false; throw new Error('lost acknowledgement'); }
        const response = receipts.get(options.mutationId); values = structuredClone(response.value); revision = response.revision; return structuredClone(response);
    });
    const preferences = createConnectionPreferences({ create: (component, schema) => createOwnedPreferenceEditor(component, schema, {
        read, global: write, identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, register: () => () => {}, mutationId: () => `choice-${++sequence}` }) });
    return { preferences, write, read, fence, lose: () => { lost = true; }, values: () => values };
}
it('individual choices write only their owning primitive and retain exact retry envelopes', async () => {
    const f = fixture(); f.lose();
    await expect(f.preferences.set('connectionProfileId', 'saved-id')).rejects.toThrow('lost acknowledgement');
    await expect(f.preferences.set('routerConnectionProfileId', 'different')).rejects.toThrow('pending connection');
    await f.preferences.set('connectionProfileId', 'saved-id');
    expect(f.write).toHaveBeenCalledTimes(2); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    expect(f.write.mock.calls[0][0]).toEqual({ connectionProfileId: 'saved-id' }); expect(f.values().connectionProfileId).toBe('saved-id');
});
it('Apply to All is one explicit field set, excludes Combat, and retries without deriving another mutation', async () => {
    const f = fixture(); await f.preferences.set('connectionProfileId', 'saved-id'); await f.preferences.set('connectionSource', 'profile'); f.lose();
    await expect(f.preferences.applyAll('state_tracker')).rejects.toThrow('lost acknowledgement');
    const response = await f.preferences.applyAll('state_tracker'); expect(response.appliedCount).toBe(9);
    expect(f.write.mock.calls.at(-1)).toEqual(f.write.mock.calls.at(-2));
    const changed = f.write.mock.calls.at(-1)[0]; expect(Object.keys(changed)).toHaveLength(27);
    expect(changed).toMatchObject({ characterCreationConnectionProfileId: 'saved-id', routerConnectionSource: 'profile' });
    expect(Object.keys(changed).some(key => key.startsWith('combat'))).toBe(false);
});
it('invalid choices, incomplete profiles and a pre-stage failure cannot leave a fake pending change', async () => {
    const f = fixture(); await expect(f.preferences.set('openaiKey', 'secret')).rejects.toThrow('owning connection');
    await expect(f.preferences.set('connectionSource', 'ollama')).rejects.toThrow('owning connection'); expect(f.write).not.toHaveBeenCalled();
    await f.preferences.set('connectionSource', 'profile');
    await expect(f.preferences.applyAll('state_tracker')).rejects.toThrow('Choose a saved profile');
    await f.preferences.set('connectionProfileId', 'valid'); expect(f.values().connectionProfileId).toBe('valid');
});
it('a revoked view cannot dispatch a late choice and pending overlaps are rejected', async () => {
    const f = fixture(); let finish;
    f.write.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const saving = f.preferences.set('connectionProfileId', 'saved');
    await expect(f.preferences.set('connectionProfileId', 'other')).rejects.toThrow('Wait for');
    f.fence.abort(); finish({}); await expect(saving).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
});
it('connection inspection requests only the schema-owned connection fields', () => {
    const read = vi.fn(() => ({ value: { connectionSource: 'default' } }));
    expect(readConnectionPreferences({ read })).toEqual({ connectionSource: 'default' });
    expect(read).toHaveBeenCalledWith('global-config', { fields: CONNECTION_PREFERENCE_FIELDS });
    expect(CONNECTION_PREFERENCE_FIELDS.some(key => /key|token|password/i.test(key))).toBe(false);
});

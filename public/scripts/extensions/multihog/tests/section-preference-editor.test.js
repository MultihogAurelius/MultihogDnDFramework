import { expect, it, vi } from 'vitest';
import { createSectionPreferenceEditor } from '../../../multihog/section-preference-editor.js';
import { SECTION_FIELDS, validSectionPreference } from '../../../multihog/section-preferences.js';
import { DEFAULT_NPC_SECTIONS, DEFAULT_PC_SECTIONS } from '../src/state/schema-sections.js';
import { DEFAULT_MODULES } from '../src/state/default-modules.js';
import { resolveLoreCategoryInstruction } from '../../../multihog/npc-card-preferences.js';
import { readFileSync } from 'node:fs';
function fixture() {
    const fence = new AbortController(), view = { scopeId: 'current', component: 'global-config', revision: 4,
        value: { npcCoreSections: DEFAULT_NPC_SECTIONS, pcCoreSections: DEFAULT_PC_SECTIONS } };
    const read = vi.fn(() => structuredClone(view));
    const write = vi.fn(async values => ({ ...view, revision: 5, value: { ...view.value, ...values } }));
    return { fence, view, read, write, options: { signal: fence.signal, read, write, mutationId: () => 'section-mutation' } };
}
it('captures only its owning section fields and edits a detached draft', async () => {
    const f = fixture(), editor = createSectionPreferenceEditor(f.options);
    expect(f.read).toHaveBeenCalledWith('global-config', { fields: SECTION_FIELDS });
    editor.value.npcCoreSections[0].name = 'Lineage';
    expect(f.view.value.npcCoreSections[0].name).toBe('Species');
    await editor.save({ npcCoreSections: editor.value.npcCoreSections });
    expect(f.write).toHaveBeenCalledWith({ npcCoreSections: editor.value.npcCoreSections }, { expectedRevision: 4, mutationId: 'section-mutation' });
    await editor.save({ _activePreset_npcSectionPresets: 'New' });
    expect(f.write.mock.calls[1][1].expectedRevision).toBe(5);
});
it('lost acknowledgement retries exactly and rejects substituted pending intent', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost ack'));
    const editor = createSectionPreferenceEditor(f.options), values = { npcCoreSections: DEFAULT_NPC_SECTIONS };
    await expect(editor.save(values)).rejects.toThrow('lost ack');
    await expect(editor.save({ pcCoreSections: DEFAULT_PC_SECTIONS })).rejects.toThrow('original pending');
    await editor.save(values); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
});
it('navigation and overlapping saves fail closed before accepting a late response', async () => {
    const f = fixture(); let done; f.write.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    const editor = createSectionPreferenceEditor(f.options), values = { npcCoreSections: DEFAULT_NPC_SECTIONS };
    const pending = editor.save(values);
    await expect(editor.save(values)).rejects.toThrow('already running');
    f.fence.abort(); done({ ...f.view, revision: 5, value: values });
    await expect(pending).rejects.toThrow('campaign changed');
});
it('malformed acknowledgements cannot advance the editor revision', async () => {
    const f = fixture(); f.write.mockResolvedValueOnce({ ...f.view, revision: 99 });
    const editor = createSectionPreferenceEditor(f.options), values = { npcCoreSections: DEFAULT_NPC_SECTIONS };
    await expect(editor.save(values)).rejects.toThrow('acknowledgement');
    await editor.save(values); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
});
it('section contracts reject duplicate identities, bad colors, unbounded catalogs and prototype names', () => {
    expect(validSectionPreference('npcCoreSections', DEFAULT_NPC_SECTIONS)).toBe(true);
    expect(validSectionPreference('pcCoreSections', DEFAULT_PC_SECTIONS)).toBe(true);
    for (const sections of [[], [DEFAULT_NPC_SECTIONS[0], DEFAULT_NPC_SECTIONS[0]], [{ ...DEFAULT_NPC_SECTIONS[0], color: 'red" onclick="bad' }]]) {
        expect(validSectionPreference('npcCoreSections', sections)).toBe(false);
    }
    expect(validSectionPreference('npcSectionPresets', JSON.parse('{"__proto__":[]}'))).toBe(false);
    expect(validSectionPreference('npcSectionPresets', Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`Preset${i}`, DEFAULT_NPC_SECTIONS])))).toBe(false);
});
it('sparse named sections preserve optional presentation fields instead of requiring a migration', () => {
    expect(validSectionPreference('npcCoreSections', [{ id: 'oath', name: 'Oath' }])).toBe(true);
    expect(validSectionPreference('npcSectionPresets', { Sparse: [{ id: 'oath', name: 'Oath' }] })).toBe(true);
    expect(validSectionPreference('npcCoreSections', [{ id: 'oath', name: 'Oath', hiddenUntilSet: 'yes' }])).toBe(false);
    expect(resolveLoreCategoryInstruction('NPC', { npcCoreSections: [{ id: 'oath', name: 'Oath' }] }, '')).not.toContain('undefined');
});
it('NPC, location and faction factory prose derives from committed sections while custom text stays literal', () => {
    const settings = { npcCoreSections: [{ ...DEFAULT_NPC_SECTIONS[0], name: 'Lineage' }], useDdMmYyFormat: true };
    for (const tag of ['NPC', 'LOC', 'FAC']) {
        const factory = DEFAULT_MODULES[tag.toLowerCase()].instruction;
        expect(resolveLoreCategoryInstruction(tag, settings, factory)).toContain('Lineage');
        expect(resolveLoreCategoryInstruction(tag, settings, 'A custom literal prompt.')).toBe('A custom literal prompt.');
        expect(DEFAULT_MODULES[tag.toLowerCase()].instruction).toBe(factory);
    }
});
it('the section dialog never reads or mutates the settings facade or rebuilds router instructions', () => {
    const file = readFileSync(new URL('../ui-editors.js', import.meta.url), 'utf8');
    const section = file.slice(file.indexOf('async function openSectionEditor('));
    expect(section).not.toContain('getSettings('); expect(section).not.toContain('routerModules');
    expect(section).not.toContain('persistEditorFields('); expect(section).toContain('await editor.save(');
});

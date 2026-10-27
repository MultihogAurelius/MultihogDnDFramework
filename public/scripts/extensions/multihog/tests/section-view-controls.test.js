import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFullViewControl, readSectionRenderType } from '../../../multihog/section-view-controls.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { validFullViewSections } from '../../../multihog/general-configuration-contract.js';
it('full-view changes inspect and write only their owning bounded collection with exact retries', async () => {
    let revision = 2, sections = ['SPELLS']; const fence = new AbortController(), view = () => ({ scopeId: 'current', component: 'global-config', revision, value: { fullViewSections: [...sections] } }), read = vi.fn(view);
    const write = vi.fn(async values => { sections = values.fullViewSections; revision++; return view(); }); write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    const control = createFullViewControl({ create: (component, schema) => createOwnedPreferenceEditor(component, schema, { read, global: write,
        identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, register: () => () => {}, mutationId: () => 'view-change' }) });
    await expect(control.toggle('INVENTORY')).rejects.toThrow('lost acknowledgement');
    // Retry the original pending envelope through the next explicit action's serialized drain.
    await control.toggle('SPELLS'); expect(write.mock.calls[1]).toEqual(write.mock.calls[0]); expect(sections).toEqual(['INVENTORY']);
    expect(read.mock.calls.every(call => call[1].fields.length <= 1)).toBe(true);
    expect(validFullViewSections(Array(129).fill('A'))).toBe(false); expect(validFullViewSections(['SPELLS', 'SPELLS'])).toBe(false);
});
it('custom section pagination reads its catalog definition rather than a mutable runtime view', () => {
    const read = vi.fn(() => ({ value: { trackerModuleDatabase: [{ tag: 'REPUTATION', renderType: 'SPELLS' }] } }));
    expect(readSectionRenderType('REPUTATION', { read })).toBe('SPELLS'); expect(readSectionRenderType('XP', { read })).toBe('XP');
    expect(read).toHaveBeenCalledWith('global-config', { fields: ['trackerModuleDatabase'] });
});
it('card event handling no longer imports the settings facade or snapshot writers', () => {
    const source = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bgetSettings\b|\bsaveGlobalFields\b|\bsaveCampaignFields\b|\bsaveSettingsFields\b|syncSettingsAndUI/);
    expect(source).toContain('createPlayerCardFromTracker()'); expect(source).toContain('bindNarratorOptions(el');
});

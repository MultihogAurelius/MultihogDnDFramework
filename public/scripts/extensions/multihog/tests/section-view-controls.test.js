import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFullViewControl, readSectionRenderType } from '../../../multihog/section-view-controls.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { validFullViewSections } from '../../../multihog/general-configuration-contract.js';
it('full-view changes inspect and write only their owning bounded collection with exact retries', async () => {
    let revision = 2, sections = ['SPELLS'], sequence = 0, committed = 0, lost = true;
    const receipts = new Map(), fence = new AbortController(), view = () => ({ scopeId: 'current', component: 'global-config', revision, value: { fullViewSections: [...sections] } }), read = vi.fn(view);
    const write = vi.fn(async (values, options) => {
        if (!receipts.has(options.mutationId)) {
            committed++;
            receipts.set(options.mutationId, { scopeId: 'current', component: 'global-config', revision: revision + 1, value: structuredClone(values) });
        }
        if (lost) { lost = false; throw new Error('lost acknowledgement'); }
        const receipt = receipts.get(options.mutationId); sections = [...receipt.value.fullViewSections]; revision = receipt.revision;
        return structuredClone(receipt);
    });
    const control = createFullViewControl({ create: (component, schema) => createOwnedPreferenceEditor(component, schema, { read, global: write,
        identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, register: () => () => {}, mutationId: () => `view-change-${++sequence}` }) });
    await expect(control.toggle('INVENTORY')).rejects.toThrow('lost acknowledgement');
    await expect(control.toggle('SPELLS')).rejects.toThrow('Retry the pending');
    await control.toggle('INVENTORY'); expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(sections).toEqual(['SPELLS', 'INVENTORY']); expect(committed).toBe(1);
    await control.toggle('SPELLS'); expect(sections).toEqual(['INVENTORY']); expect(committed).toBe(2);
    expect(read.mock.calls.every(call => call[1].fields.length <= 1)).toBe(true);
    expect(validFullViewSections(Array(129).fill('A'))).toBe(false); expect(validFullViewSections(['SPELLS', 'SPELLS'])).toBe(false);
});
it('custom section pagination reads its catalog definition rather than a mutable runtime view', () => {
    const read = vi.fn(() => ({ value: { trackerModuleDatabase: [{ tag: 'REPUTATION', renderType: 'SPELLS' }] } }));
    expect(readSectionRenderType('REPUTATION', { read })).toBe('SPELLS'); expect(readSectionRenderType('XP', { read })).toBe('XP');
    expect(read).toHaveBeenCalledWith('global-config', { fields: ['trackerModuleDatabase'] });
});
it('a failed inspection does not turn the next section-view attempt into a no-op', async () => {
    const transform = vi.fn().mockRejectedValueOnce(new Error('authority unavailable')).mockResolvedValueOnce(), flush = vi.fn();
    const control = createFullViewControl({ create: () => ({ transform, flush, hasPending: () => false, isCurrent: () => true }) });
    await expect(control.toggle('SPELLS')).rejects.toThrow('authority unavailable');
    await control.toggle('INVENTORY');
    expect(transform).toHaveBeenCalledTimes(2); expect(flush).not.toHaveBeenCalled();
});
it('card event handling no longer imports the settings facade or snapshot writers', () => {
    const source = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bgetSettings\b|\bsaveGlobalFields\b|\bsaveCampaignFields\b|\bsaveSettingsFields\b|syncSettingsAndUI/);
    expect(source).toContain('createPlayerCardFromTracker()'); expect(source).toContain('bindNarratorOptions(el');
});

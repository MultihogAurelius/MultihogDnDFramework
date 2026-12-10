import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCharacterCreatorStateReader } from '../../../multihog/character-creator-state.js';
import { createCharacterPresetEditor } from '../../../multihog/character-creator-editor.js';
import { validCreatorDraft, validCreatorPresets, invalidCharacterCreatorConfiguration } from '../../../multihog/character-creator-contract.js';

function fixture() {
    const signal = new AbortController(), source = [{ id: 'existing', name: 'Hero', data: { level: '3' }, extension: { keep: true } }];
    const read = vi.fn(() => ({ revision: 4, value: { characterCreatorPresets: structuredClone(source) } }));
    const write = vi.fn(async values => ({ component: 'global-config', scopeId: 'current', revision: 5, value: structuredClone(values) }));
    const createId = vi.fn(() => 'allocated-once');
    return { signal, source, read, write, createId, options: { signal: signal.signal, read, write, createId,
        flush: vi.fn(async () => {}), mutationId: () => 'same-mutation' } };
}
it('creation reads only owning components and preserves enabled custom prompt bodies', () => {
    let chatId = 'first';
    const documents = {
        'global-config': { trackerModuleDatabase: [{ id: 'custom', tag: 'REPUTATION', scope: 'chat', prompt: 'Faction standing', template: 'Standing: 0' }] },
        'campaign-config': { modules: { character: false }, setup: { customFieldStates: { REPUTATION: true } } },
        scheduler: { use24hTime: true }, tracker: { currentMemo: 'Original campaign' },
    };
    const read = vi.fn((component, options) => ({ scopeId: chatId, value: Object.fromEntries(options.fields.map(key => [key, documents[component][key]])) }));
    const reader = createCharacterCreatorStateReader({ read, identity: () => ({ state: 'loaded', chatId }) });
    const view = reader.configuration();
    expect(view.modules.character).toBe(false);
    expect(view.customFields[0]).toMatchObject({ enabled: true, prompt: 'Faction standing', template: 'Standing: 0' });
    expect(read.mock.calls.map(call => call[0])).toEqual(['global-config', 'campaign-config', 'scheduler']);
    expect(reader.memo('first')).toBe('Original campaign');
    reader.setPanelOpen(true); chatId = 'second'; expect(reader.panelOpen()).toBe(false);
    expect(() => reader.memo('first')).toThrow('not loaded');
    documents['campaign-config'].setup = {}; expect(reader.configuration().customFields[0].enabled).toBe(false);
    chatId = 'first'; expect(reader.panelOpen()).toBe(true);
});
it('creation handles frozen component views containing global game systems and linked fields', () => {
    const deepFreeze = value => {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
            for (const child of Object.values(value)) deepFreeze(child);
            Object.freeze(value);
        }
        return value;
    };
    const documents = {
        'global-config': {
            trackerModuleDatabase: [{ id: 'stress-field', tag: 'STRESS', scope: 'chat', prompt: 'Stress track', template: 'Stress: 0' }],
            gameSystemDatabase: [{ id: 'stress-system', name: 'Stress', scope: 'global', globalEnabled: true, customFieldTag: 'STRESS' }],
        },
        'campaign-config': { modules: { character: true }, setup: { customFieldStates: {}, gameSystemStates: {} } },
        scheduler: { use24hTime: false, useDdMmYyFormat: false, initialDate: 'Day 1', initialTime: '08:00 AM' },
    };
    const read = vi.fn((component, options) => deepFreeze({
        scopeId: 'first',
        value: Object.fromEntries(options.fields.map(key => [key, structuredClone(documents[component][key])])),
    }));
    const reader = createCharacterCreatorStateReader({ read, identity: () => ({ state: 'loaded', chatId: 'first' }) });
    const view = reader.configuration();
    expect(view.customFields).toHaveLength(1);
    expect(view.customFields[0]).toMatchObject({ tag: 'STRESS', scope: 'global', enabled: true, prompt: 'Stress track' });
});
it('same-name overwrite preserves immutable ID and unknown metadata without mutating the captured catalog', async () => {
    const f = fixture(), editor = await createCharacterPresetEditor(f.options);
    const result = await editor.submit({ type: 'save', name: ' hero ', data: { level: '7' } });
    expect(result.preset).toEqual({ id: 'existing', name: 'hero', data: { level: '7' }, extension: { keep: true } });
    expect(f.source[0].data.level).toBe('3'); expect(f.createId).not.toHaveBeenCalled();
    expect(f.write.mock.calls[0][1]).toEqual({ expectedRevision: 4, mutationId: 'same-mutation' });
});
it('an uncertain create retries exactly, allocating one ID and rejecting changed intent', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    const editor = await createCharacterPresetEditor(f.options), operation = { type: 'save', name: 'New', data: { name: 'Alice' } };
    await expect(editor.submit(operation)).rejects.toThrow('lost acknowledgement');
    await expect(editor.submit({ ...operation, name: 'Different' })).rejects.toThrow('original pending');
    await editor.submit(operation);
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.createId).toHaveBeenCalledOnce();
});
it('navigation and overlapping submissions never publish success into another view', async () => {
    const f = fixture(); let resolve; f.write.mockImplementation(() => new Promise(done => { resolve = done; }));
    const editor = await createCharacterPresetEditor(f.options), operation = { type: 'delete', id: 'existing' }, pending = editor.submit(operation);
    await expect(editor.submit(operation)).rejects.toThrow('no longer writable');
    f.signal.abort(); resolve({}); expect(await pending).toEqual({ detached: true });
    await expect(editor.submit(operation)).rejects.toThrow('no longer writable');
});
it('invalid acknowledgement cannot complete the editor; cancelled inspection never writes', async () => {
    const f = fixture(); f.write.mockResolvedValue({ component: 'global-config', scopeId: 'current', revision: 5, value: { characterCreatorPresets: f.source } });
    const editor = await createCharacterPresetEditor(f.options);
    await expect(editor.submit({ type: 'delete', id: 'existing' })).rejects.toThrow('Invalid character preset acknowledgement');
    const cancelled = fixture(); cancelled.signal.abort();
    await expect(createCharacterPresetEditor(cancelled.options)).rejects.toThrow('view changed'); expect(cancelled.write).not.toHaveBeenCalled();
});
it('form and catalog validation reject nested payloads, duplicate identities and oversized data', () => {
    expect(validCreatorDraft({ name: 'Hero', level: 3, enabled: false })).toBe(true);
    expect(validCreatorDraft({ nested: {} })).toBe(false); expect(validCreatorDraft({ text: 'x'.repeat(128 * 1024) })).toBe(false);
    const row = { id: 'one', name: 'Hero', data: {} };
    expect(validCreatorPresets([row, { ...row, id: 'two', name: ' HERO ' }])).toBe(false);
    expect(validCreatorPresets(Array.from({ length: 33 }, (_, i) => ({ ...row, id: `${i}`, name: `${i}` })))).toBe(false);
    expect(invalidCharacterCreatorConfiguration({ onboardingLevel: 0 }, ['onboardingLevel'])).toBeTruthy();
    expect(invalidCharacterCreatorConfiguration({ onboardingLevel: 2 }, ['onboardingLevel'])).toBeNull();
});
it('creator runtime has no mutable settings facade or snapshot save helper', () => {
    const source = readFileSync(new URL('../character-creator.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bgetSettings\s*\(|\bsaveGlobalFields\s*\(/);
    expect(source).not.toContain("from './state-manager.js'");
});

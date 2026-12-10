import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCyoaConfigurationEditor, readCyoaConfiguration, readCyoaVisualConfiguration } from '../../../multihog/cyoa-configuration-editor.js';
import { prepareCyoaIntent, parseCyoaPresetExport, validateCyoaIntent } from '../../../multihog/cyoa-configuration-contract.js';
function fixture() {
    const fence = new AbortController(); let globalRevision = 2, campaignRevision = 3, config = { useXmlTag: true };
    const capture = vi.fn(() => ({ chat: { chatId: 'original', revision: 4 }, globalView: { revision: globalRevision }, campaignView: { revision: campaignRevision } }));
    const write = vi.fn(async operation => {
        config = { ...config, ...operation.values }; campaignRevision++;
        return { ok: true, type: operation.type, chatId: 'original', chatRevision: 4, revisions: { 'global-config': globalRevision, 'campaign-config': campaignRevision } };
    });
    const options = { identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal,
        flush: vi.fn(async () => {}), capture, assert: vi.fn(), read: () => structuredClone(config), write, mutationId: vi.fn(() => 'same-mutation') };
    return { options, write, capture, fence };
}
it('opening the editor only reads captured authorities; presets are absent from a setting mutation', async () => {
    const f = fixture(), editor = await createCyoaConfigurationEditor(f.options);
    expect(f.write).not.toHaveBeenCalled(); expect(editor.read()).toEqual({ useXmlTag: true });
    await editor.commit({ type: 'settings', values: { useXmlTag: false } });
    expect(f.write.mock.calls[0][0]).toEqual({ type: 'settings', values: { useXmlTag: false } });
    expect(editor.read().useXmlTag).toBe(false);
});
it('the no-chat editor acknowledges saved CYOA defaults using only the global revision', async () => {
    let revision = 2, useXmlTag = true;
    const write = vi.fn(async operation => {
        useXmlTag = operation.values.useXmlTag;
        return { ok: true, type: operation.type, chatId: '', chatRevision: 0, revisions: { 'global-config': ++revision } };
    });
    const editor = await createCyoaConfigurationEditor({
        identity: () => ({ state: 'unloaded', chatId: '' }), signal: () => new AbortController().signal,
        flush: async () => {}, capture: () => ({ chat: null, campaignView: null, globalView: { revision } }),
        assert: vi.fn(), read: () => ({ useXmlTag }), write, mutationId: () => 'default-cyoa-change',
    });
    await editor.commit({ type: 'settings', values: { useXmlTag: false } });
    expect(write.mock.calls[0][1].context.chat).toBeNull();
    expect(editor.read().useXmlTag).toBe(false);
});
it('an uncertain save retries the immutable intent and nonce rather than capturing newer revisions', async () => {
    const f = fixture(), editor = await createCyoaConfigurationEditor(f.options), intent = { type: 'settings', values: { useXmlTag: false } };
    f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(editor.commit(intent)).rejects.toThrow('lost acknowledgement');
    await expect(editor.commit({ type: 'settings', values: { useXmlTag: true } })).rejects.toThrow('pending CYOA');
    expect(f.capture).toHaveBeenCalledOnce(); await editor.commit(intent);
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.options.mutationId).toHaveBeenCalledOnce();
});
it('navigation during startup flushing dispatches nothing, and a late result cannot publish', async () => {
    const f = fixture(); f.options.flush.mockImplementation(async () => f.fence.abort());
    await expect(createCyoaConfigurationEditor(f.options)).rejects.toThrow('configuration view changed'); expect(f.write).not.toHaveBeenCalled();
    const g = fixture(), editor = await createCyoaConfigurationEditor(g.options);
    g.write.mockImplementation(async () => { g.fence.abort(); return {}; });
    expect(await editor.commit({ type: 'settings', values: { useXmlTag: false } })).toEqual({ detached: true });
    expect(editor.read().useXmlTag).toBe(true);
});
it('overlap, stale contexts and invalid acknowledgement fail closed', async () => {
    const f = fixture(), editor = await createCyoaConfigurationEditor(f.options); let finish;
    f.write.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const save = editor.commit({ type: 'settings', values: { useXmlTag: false } });
    await expect(editor.commit({ type: 'settings', values: { useXmlTag: false } })).rejects.toThrow('non-overlapping');
    finish({ ok: true, chatId: 'foreign' }); await expect(save).rejects.toThrow('Invalid CYOA acknowledgement');
    expect(editor.read().useXmlTag).toBe(true);
    const g = fixture(), other = await createCyoaConfigurationEditor(g.options); g.options.assert.mockImplementation(() => { throw new Error('revision changed'); });
    await expect(other.commit({ type: 'settings', values: { useXmlTag: false } })).rejects.toThrow('revision changed'); expect(g.write).not.toHaveBeenCalled();
});
it('visual reads never need campaign state, and full reads combine defaults with their actual owners', () => {
    const read = vi.fn(component => component === 'global-config' ? { scopeId: 'current',
        value: { cyoaVisualConfig: { buttonColor: '#112233' }, narratorDefaults: { cyoaConfig: { useEmojis: false } } } }
        : { scopeId: 'original', value: { cyoaConfig: { useXmlTag: false, buttonColor: '#ffffff' } } });
    expect(readCyoaVisualConfiguration({ read }).buttonColor).toBe('#112233'); expect(read).toHaveBeenCalledOnce();
    const config = readCyoaConfiguration({ read, identity: () => ({ state: 'loaded', chatId: 'original' }) });
    expect(config).toMatchObject({ useXmlTag: false, useEmojis: true, buttonColor: '#112233' });
    expect(readCyoaConfiguration({ read, identity: () => ({ state: 'unloaded' }) })).toMatchObject({ useXmlTag: true, useEmojis: false });
});
it('preset imports preserve extension metadata and resolve collisions without rewriting the catalog', () => {
    const operation = parseCyoaPresetExport(JSON.stringify({ format: 'multihog-cyoa-preset', version: 1, name: 'Mage.1', slots: [{ type: 'roll', extra: { retained: true } }] }));
    expect(operation.slots).toEqual([{ type: 'narrative', extra: { retained: true } }]);
    const prepared = prepareCyoaIntent({}, { cyoaConfig: { presets: { 'Mage.1': [{ type: 'normal' }] } } }, operation);
    expect(prepared).toEqual({ name: 'Mage.1 (2)', globalOperations: [], campaignOperations: [{ type: 'set', path: ['cyoaConfig', 'presets', 'Mage.1 (2)'], value: operation.slots }] });
    expect(() => validateCyoaIntent({ type: 'settings', values: { presets: {} } })).toThrow('Unknown CYOA');
});
it('the CYOA dialog uses captured intents, awaits Apply, and has no settings facade or snapshot save', () => {
    const dialog = readFileSync(new URL('../../../multihog/cyoa-settings-dialog.js', import.meta.url), 'utf8');
    expect(dialog).not.toMatch(/getSettings\(|commitUiFields|queueUiFields|scheduleAutoApply/);
    expect(dialog).toContain('popup.onClosing = async closing'); expect(dialog).toContain("saveOperation({ type: 'settings', values })");
    expect(dialog).toContain('...original, type'); expect(dialog).toContain('${escapeHtml(initialPrompt)}');
});

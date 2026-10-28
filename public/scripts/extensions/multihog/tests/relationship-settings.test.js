import { expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { CONFIRM: 2 } }));
import { showRelationshipSettings } from '../../../multihog/relationship-settings.js';
import { readFileSync } from 'node:fs';

function fixture() {
    let current = true, pending = null;
    const prompt = { value: 'custom', focus: vi.fn() }, reset = { addEventListener: vi.fn() }, selected = { value: 'regex' };
    const body = { innerHTML: '', querySelector: selector => selector.endsWith('_reset') ? reset : selector.startsWith('input') ? selected : prompt };
    const root = { createElement: () => body }, editor = { isCurrent: () => current, builtInPrompt: 'Factory -150 through +150',
        values: { npcRelationshipUpdateMode: 'state_tracker', npcRelationshipStateTrackerPrompt: '<literal>' },
        get pending() { return pending; }, save: vi.fn(async () => { pending = null; return { detached: false }; }) };
    const create = vi.fn(async () => editor), popup = vi.fn(async () => true), onSaved = vi.fn();
    return { editor, prompt, reset, selected, body, create, popup, onSaved, navigate() { current = false; }, pending(value) { pending = value; },
        options: { root, create, popup, onSaved } };
}
it('keeps popup text local, escapes instructions and waits for acknowledgement before refresh', async () => {
    const f = fixture(); let finish; f.editor.save.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const saving = showRelationshipSettings(f.options); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(f.body.innerHTML).toContain('&lt;literal&gt;'); expect(f.body.innerHTML).not.toContain('><literal><');
    expect(f.editor.save).toHaveBeenCalledWith({ npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'custom' });
    expect(f.onSaved).not.toHaveBeenCalled(); finish({ detached: false }); await saving; expect(f.onSaved).toHaveBeenCalledOnce();
});
it('reset clears the override rather than freezing the current campaign range into settings', async () => {
    const f = fixture(); f.popup.mockImplementation(async () => { f.reset.addEventListener.mock.calls[0][1](); return true; });
    await showRelationshipSettings(f.options); expect(f.prompt.focus).toHaveBeenCalledOnce();
    expect(f.editor.save.mock.calls[0][0].npcRelationshipStateTrackerPrompt).toBe('');
});
it('reopening retries the same failed request before allowing another draft', async () => {
    const f = fixture(); f.editor.save.mockImplementationOnce(async values => { f.pending(values); throw new Error('Lost acknowledgement'); });
    await expect(showRelationshipSettings(f.options)).rejects.toThrow('Lost acknowledgement'); expect(f.onSaved).not.toHaveBeenCalled();
    await showRelationshipSettings(f.options); expect(f.create).toHaveBeenCalledOnce(); expect(f.popup).toHaveBeenCalledOnce();
    expect(f.editor.save.mock.calls[1]).toEqual(f.editor.save.mock.calls[0]); expect(f.onSaved).toHaveBeenCalledOnce();
});
it('cancel, navigation and detached acknowledgements never claim a saved view', async () => {
    const cancel = fixture(); cancel.popup.mockResolvedValue(false); expect(await showRelationshipSettings(cancel.options)).toEqual({ cancelled: true }); expect(cancel.editor.save).not.toHaveBeenCalled();
    const before = fixture(); before.popup.mockImplementation(async () => { before.navigate(); return true; });
    expect(await showRelationshipSettings(before.options)).toEqual({ detached: true }); expect(before.editor.save).not.toHaveBeenCalled();
    const late = fixture(); late.editor.save.mockResolvedValue({ detached: true });
    expect(await showRelationshipSettings(late.options)).toEqual({ detached: true }); expect(late.onSaved).not.toHaveBeenCalled();
    const lateError = fixture(); lateError.editor.save.mockImplementation(async () => { lateError.navigate(); throw new Error('Old view failed'); });
    expect(await showRelationshipSettings(lateError.options)).toEqual({ detached: true }); expect(lateError.onSaved).not.toHaveBeenCalled();
    const opening = fixture(), fence = new AbortController(); opening.create.mockImplementation(async () => { fence.abort(); throw new Error('Old load failed'); });
    expect(await showRelationshipSettings({ ...opening.options, signal: () => fence.signal })).toEqual({ detached: true });
});
it('the entrypoint has no settings reads or snapshot writer and exposes no dead Main fetch/build adapter', () => {
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(source).toContain('showRelationshipSettings({ onSaved: scheduleAutoApply })');
    expect(source).not.toMatch(/getSettings\(|saveSettingsFields|commitUiFields|queueUiFields|fetchBaseSyspromptRaw|buildSysprompt/);
    expect(source).toContain("fields: ['trackerModuleDatabase']"); expect(source).toContain('exportModules(fields)');
    const bridge = readFileSync(new URL('../src/app/runtime-bridge.js', import.meta.url), 'utf8'); expect(bridge).not.toContain('fetchBaseSyspromptRaw');
});

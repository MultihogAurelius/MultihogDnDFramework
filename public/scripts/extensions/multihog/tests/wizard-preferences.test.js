import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { productionFiles, SCAN_ROOTS, stripComments } from './runtime-coupling-scan.js';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createWizardPreferences } from '../../../multihog/wizard-preferences.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from '../../../multihog/utility-editor-context.js';

afterEach(() => vi.useRealTimers());
function fixture() {
    const target = { state: 'loaded', chatId: 'chat', revision: 4 }, fence = new AbortController();
    const values = { gameSystemWizardLookback: 10, gameSystemWizardLookbackAll: false, gameSystemWizardInjectLore: false,
        gameSystemWizardInjectMemo: false, gameSystemWizardInjectModulePrompts: false, gameSystemWizardModuleExampleKeys: [],
        gameSystemWizardSystemPrompt: '', customFields: [], customSyspromptLibrary: [], gameSystems: [] };
    let revision = 3;
    const read = vi.fn((component, { fields = [], chatId } = {}) => ({ component,
        scopeId: component === 'global-config' ? 'current' : chatId || target.chatId,
        revision: component === 'global-config' ? revision : 2,
        value: Object.fromEntries(fields.filter(field => Object.hasOwn(values, field)).map(field => [field, structuredClone(values[field])])) }));
    const identity = () => target;
    const write = vi.fn(async (changed, options) => {
        expect(options.expectedRevision).toBe(revision);
        Object.assign(values, structuredClone(changed)); revision++;
        return { component: 'global-config', scopeId: 'current', revision, value: structuredClone(changed) };
    });
    const context = captureUtilityEditorContext({ globalFields: [], read, identity });
    const editor = createWizardPreferences({ context, read, write,
        assert: captured => assertUtilityEditorContext(captured, { read, identity }), identity,
        signal: () => fence.signal, register: () => () => {} });
    const prefs = lookback => ({ lookback, lookbackAll: false, injectLore: false, injectMemo: false, injectModulePrompts: false, moduleExampleKeys: [] });
    return { editor, values, write, target, fence, prefs, externalChange: () => revision++ };
}
it('does not write on open or mutate acknowledged values while a draft is pending', async () => {
    const f = fixture(); f.editor.stageContext(f.prefs(10), 0); await f.editor.flush();
    expect(f.write).not.toHaveBeenCalled();
    f.editor.stageContext(f.prefs(0), 0);
    expect(f.values.gameSystemWizardLookback).toBe(10);
    await f.editor.flush();
    expect(f.write).toHaveBeenCalledExactlyOnceWith({ gameSystemWizardLookback: 0 }, expect.objectContaining({ expectedRevision: 3 }));
    expect(f.editor.context.globalView.revision).toBe(4); f.editor.assertCurrent();
});
it('debounces only owned preference leaves and advances approval context after its own acknowledgement', async () => {
    vi.useFakeTimers(); const f = fixture();
    f.editor.stagePrompt(' Custom instructions '); f.editor.stageContext(f.prefs(20));
    await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await f.editor.flush();
    expect(f.write).toHaveBeenCalledOnce();
    expect(f.write.mock.calls[0][0]).toEqual({ gameSystemWizardSystemPrompt: 'Custom instructions', gameSystemWizardLookback: 20 });
    expect(f.editor.context.globalView.revision).toBe(4);
});
it('retains the exact uncertain envelope and never rebases an unrelated change', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('Response lost'));
    f.editor.stageContext(f.prefs(12), 0);
    await expect(f.editor.flush()).rejects.toThrow('Response lost');
    await f.editor.flush();
    expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    f.externalChange();
    expect(() => f.editor.stagePrompt('Different')).toThrow('editor context changed');
    expect(f.editor.context.globalView.revision).toBe(4);
});
it('rejects malformed acknowledgement and navigation without blessing the review context', async () => {
    const f = fixture(); f.write.mockResolvedValueOnce({ component: 'global-config', scopeId: 'current', revision: 4, value: {} });
    f.editor.stageContext(f.prefs(12), 0);
    await expect(f.editor.flush()).rejects.toThrow('Invalid Wizard preference acknowledgement');
    expect(f.editor.context.globalView.revision).toBe(3);
    f.fence.abort(); f.target.chatId = 'other';
    await expect(f.editor.flush()).rejects.toThrow('Wizard preferences panel campaign changed');
});
it('does not use mutable settings or legacy snapshot saves in any Wizard path', () => {
    const source = readFileSync(new URL('../game-systems.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/getSettings\(|saveSettingsFields|persistGameSystemFields|settings\.gameSystemWizard\w+\s*=/);
    expect(source).toContain('await wizard.flush()');
    expect(source).toContain('context: wizard.context');
});
it('has no remaining first-party settings facade caller or import', () => {
    expect(existsSync(new URL('../src/state/settings.js', import.meta.url))).toBe(false);
    for (const root of SCAN_ROOTS) for (const file of productionFiles(root)) {
        const source = stripComments(readFileSync(file, 'utf8'));
        expect(source, file).not.toMatch(/\bgetSettings\b|\bgetEffectiveRouterCampaignPrefix\b/);
        if (!file.endsWith('sqlite-state-store.js')) expect(source, file).not.toMatch(/\bgetRuntimeSettings\b/);
    }
});

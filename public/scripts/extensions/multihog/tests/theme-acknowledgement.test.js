import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), send: vi.fn(), apply: vi.fn(), brightness: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read, commitGlobalValues: services.commit }));
vi.mock('../../../multihog/theme-generation-client.js', () => ({ generateTrackerTheme: services.send }));
vi.mock('../src/ui/panel/panel-appearance.js', () => ({
    applyTrackerThemeToDom: services.apply, applyLightThemeBrightnessToDom: services.brightness,
}));

const keys = ['bg', 'blur', 'border', 'text', 'text-muted', 'font', 'font-mono', 'accent', 'accent-dim',
    'accent-bg', 'card-border', 'shadow', 'header-bg', 'card-bg', 'card-header'];
const theme = Object.fromEntries(keys.map(key => [`--rt-custom-${key}`, '#abcdef']));

describe('acknowledged theme actions', () => {
    let module, fields, value, revision;
    beforeEach(async () => {
        vi.resetModules(); vi.clearAllMocks();
        revision = 9;
        value = { customTheme: null, trackerTheme: 'rt-theme-native', savedThemes: {}, maxTokens: 1000 };
        services.read.mockImplementation(() => ({ revision, value: structuredClone(value) }));
        services.commit.mockImplementation(async (values, options) => {
            if (options.expectedRevision !== revision) throw new Error('Revision conflict');
            value = { ...value, ...structuredClone(values) }; revision++;
            return { revision, value: structuredClone(values) };
        });
        services.send.mockResolvedValue(theme);
        fields = new Map([
            ['rpg_tracker_theme_prompt', { value: 'An ocean theme' }],
            ['rpg_tracker_theme_generate', { disabled: false }],
            ['rpg_tracker_theme_iterate', { disabled: false }],
            ['rpg_tracker_theme_wizard_status', { style: {}, textContent: '' }],
            ['rpg_tracker_theme_select', { value: 'rt-theme-native' }],
        ]);
        vi.stubGlobal('document', { getElementById: id => fields.get(id), createElement: () => ({ style: {} }),
            head: { appendChild: element => fields.set(element.id, element) } });
        vi.stubGlobal('toastr', { success: vi.fn(), info: vi.fn(), error: vi.fn() });
        module = await import('../theme-manager.js');
    });
    afterEach(() => vi.unstubAllGlobals());

    it('never applies or announces a generated theme before acknowledgement', async () => {
        let acknowledge;
        const realCommit = services.commit.getMockImplementation();
        services.commit.mockImplementationOnce((...args) => new Promise(resolve => { acknowledge = () => resolve(realCommit(...args)); }));
        const pending = module.openThemeWizard();
        await vi.waitFor(() => expect(services.commit).toHaveBeenCalledOnce());
        expect(services.apply).not.toHaveBeenCalled();
        expect(globalThis.toastr.success).not.toHaveBeenCalled();
        expect(value.customTheme).toBeNull();
        acknowledge(); await pending;
        expect(value.customTheme).toEqual(theme);
        expect(services.commit).toHaveBeenCalledWith({ customTheme: theme, trackerTheme: 'rt-theme-custom' }, { expectedRevision: 9 });
        expect(services.apply).toHaveBeenCalledWith('rt-theme-custom');
        expect(globalThis.toastr.success).toHaveBeenCalledOnce();
    });

    it('fails closed if global state changes while the provider is running', async () => {
        let finish;
        services.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = module.openThemeWizard();
        revision++;
        finish(theme); await pending;
        expect(value.customTheme).toBeNull();
        expect(services.apply).not.toHaveBeenCalled();
        expect(globalThis.toastr.success).not.toHaveBeenCalled();
        expect(fields.get('rpg_tracker_theme_wizard_status').textContent).toContain('not saved');
        expect(fields.get('rpg_tracker_theme_generate').disabled).toBe(false);
    });

    it('undo restores the acknowledged outgoing theme only and pops after success', async () => {
        await module.openThemeWizard();
        value.customTheme = { changed: 'manual edit' };
        await expect(module.undoThemeChange()).rejects.toThrow('will not overwrite');
        expect(services.commit).toHaveBeenCalledOnce();
        value.customTheme = theme;
        services.commit.mockRejectedValueOnce(new Error('Failed acknowledgement'));
        await expect(module.undoThemeChange()).rejects.toThrow('Failed acknowledgement');
        await module.undoThemeChange();
        expect(value.customTheme).toBeNull();
        expect(value.trackerTheme).toBe('rt-theme-native');
        expect(services.apply).toHaveBeenLastCalledWith('rt-theme-native');
        expect(fields.get('rpg_tracker_theme_select').value).toBe('rt-theme-native');
    });

    it('saves only the inspected theme library and requires explicit overwrite', async () => {
        value.customTheme = theme;
        value.savedThemes = { Existing: { '--rt-custom-bg': '#123456' } };
        const view = module.readThemeSettings();
        await expect(module.saveThemeToLibrary('Existing', view)).rejects.toThrow('already exists');
        await module.saveThemeToLibrary('Ocean', view);
        expect(services.commit).toHaveBeenCalledWith({ savedThemes: { Existing: { '--rt-custom-bg': '#123456' }, Ocean: theme } },
            { expectedRevision: 9 });
        await expect(module.saveThemeToLibrary('Other', view)).rejects.toThrow('Revision conflict');
    });

    it('does not apply a selected theme on failed persistence', async () => {
        services.commit.mockRejectedValueOnce(new Error('Rejected'));
        await expect(module.selectTrackerTheme('rt-theme-fantasy')).rejects.toThrow('Rejected');
        expect(services.apply).not.toHaveBeenCalled();
        expect(value.trackerTheme).toBe('rt-theme-native');
    });

    it('previews brightness locally, commits it by revision, and restores the saved value after a rejected write', async () => {
        value.lightThemeBrightness = 94;
        const listeners = new Map();
        const slider = { valueAsNumber: 80, addEventListener: (type, cb) => listeners.set(type, cb) };
        fields.set('rpg_tracker_light_brightness', slider);
        module.bindLightThemeBrightness();
        expect(services.brightness).toHaveBeenLastCalledWith(94);
        listeners.get('input')();
        expect(services.brightness).toHaveBeenLastCalledWith(80);
        expect(services.commit).not.toHaveBeenCalled();
        await listeners.get('change')();
        expect(services.commit).toHaveBeenCalledWith({ lightThemeBrightness: 80 }, { expectedRevision: 9 });
        expect(value.lightThemeBrightness).toBe(80);
        slider.valueAsNumber = 86;
        services.commit.mockRejectedValueOnce(new Error('Rejected'));
        await listeners.get('change')();
        expect(services.brightness).toHaveBeenLastCalledWith(80);
        expect(slider.disabled).toBe(false);
    });

    it('has no flat settings or runtime-action authority', () => {
        const source = readFileSync(new URL('../theme-manager.js', import.meta.url), 'utf8');
        expect(source).not.toContain('getSettings(');
        expect(source).not.toContain('saveGlobalFields(');
        expect(source).not.toContain('runtime-bridge.js');
        expect(source).not.toContain('persistThemeFields');
        expect(source).not.toContain('sendStateRequest');
        expect(source).not.toContain('JSON.parse');
        expect(source).not.toContain('systemPrompt');
    });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), scale: vi.fn(), apply: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ commitGlobalValues: services.commit }));
vi.mock('../src/ui/panel/panel-appearance.js', async () => ({
    readPanelAppearance: services.read, scalePanelBackgroundImage: services.scale, applyPanelBackgroundToDom: services.apply,
    PANEL_BG_TRACKER_KEYS: { dayKey: 'panelBgImage', nightKey: 'panelBgImageNight', strengthKey: 'panelBgOverlayStrength' },
    PANEL_BG_AGENT_KEYS: { dayKey: 'agentPanelBgImage', nightKey: 'agentPanelBgImageNight', strengthKey: 'agentPanelBgOverlayStrength' },
    getPanelBgConfig: (settings, keys) => ({ daySrc: settings[keys.dayKey] || '', nightSrc: settings[keys.nightKey] || '',
        strength: (settings[keys.strengthKey] ?? 55) / 100 }),
}));
import { createPanelBackgroundController } from '../src/features/panel-background-controller.js';
import { bindPanelBackgroundControls } from '../src/ui/panel/panel-background-controls.js';
import { PANEL_BG_TRACKER_KEYS, PANEL_BG_AGENT_KEYS } from '../src/ui/panel/panel-appearance.js';

describe('acknowledged panel background editors', () => {
    let revision, value;
    beforeEach(() => {
        vi.clearAllMocks(); revision = 4;
        value = { panelBgImage: 'https://example.test/old.jpg', panelBgOverlayStrength: 55, agentPanelBgImage: '/media/agent.jpg' };
        services.read.mockImplementation(() => ({ revision, value: structuredClone(value) }));
        services.commit.mockImplementation(async (values, options) => {
            if (options.expectedRevision !== revision) throw new Error('Revision conflict');
            Object.assign(value, structuredClone(values)); revision++;
            return { revision, value: structuredClone(value) };
        });
        services.scale.mockResolvedValue('data:image/jpeg;base64,scaled');
    });
    afterEach(() => vi.unstubAllGlobals());

    it('captures revision before file reading and never publishes a stale resized image', async () => {
        let finish;
        const controller = createPanelBackgroundController(PANEL_BG_TRACKER_KEYS);
        const pending = controller.setImage('day', () => new Promise(resolve => { finish = resolve; }));
        expect(services.commit).not.toHaveBeenCalled();
        revision++;
        finish('data:image/png;base64,original');
        await expect(pending).rejects.toThrow('Revision conflict');
        expect(services.scale).toHaveBeenCalledWith('data:image/png;base64,original');
        expect(services.commit).toHaveBeenCalledWith({ panelBgImage: 'data:image/jpeg;base64,scaled' }, { expectedRevision: 4 });
        expect(value.panelBgImage).toBe('https://example.test/old.jpg');
    });

    it('writes only the selected owning field, including explicit empty images', async () => {
        const controller = createPanelBackgroundController(PANEL_BG_AGENT_KEYS);
        await controller.setImage('night', () => ' https://example.test/night.jpg ');
        expect(services.commit).toHaveBeenLastCalledWith({ agentPanelBgImageNight: 'https://example.test/night.jpg' }, { expectedRevision: 4 });
        await controller.setImage('day', () => '');
        expect(services.commit).toHaveBeenLastCalledWith({ agentPanelBgImage: '' }, { expectedRevision: 5 });
        expect(value.panelBgImage).toBe('https://example.test/old.jpg');
    });

    it('validates owners, slots, image sources and bounded strengths before writes', async () => {
        expect(() => createPanelBackgroundController({ dayKey: 'currentMemo' })).toThrow('owner');
        const controller = createPanelBackgroundController(PANEL_BG_TRACKER_KEYS);
        await expect(controller.setImage('other', () => '')).rejects.toThrow('slot');
        await expect(controller.setImage('day', () => 'javascript:alert(1)')).rejects.toThrow('https');
        await expect(controller.setImage('day', () => 'data:text/html,hello')).rejects.toThrow('https');
        await expect(controller.setStrength(101)).rejects.toThrow('between');
        await expect(controller.setStrength(NaN)).rejects.toThrow('between');
        expect(services.commit).not.toHaveBeenCalled();
        await controller.setStrength(30.4);
        expect(services.commit).toHaveBeenCalledWith({ panelBgOverlayStrength: 30 }, { expectedRevision: 4 });
    });

    function controls() {
        const elements = new Map();
        for (const suffix of ['preview', 'night_preview', 'overlay', 'overlay_val', 'url', 'upload', 'file',
            'night_upload', 'night_file', 'clear', 'night_clear']) {
            const handlers = {};
            elements.set(`test_${suffix}`, { value: '', style: {}, disabled: false, handlers,
                addEventListener: (event, callback) => { handlers[event] = callback; }, click: vi.fn() });
        }
        vi.stubGlobal('document', { getElementById: id => elements.get(id) });
        vi.stubGlobal('toastr', { error: vi.fn(), success: vi.fn() });
        bindPanelBackgroundControls({ idPrefix: 'test', keys: PANEL_BG_TRACKER_KEYS, readFile: vi.fn() });
        return suffix => elements.get(`test_${suffix}`);
    }

    it('keeps pending URL edits out of the rendered panel and restores controls after rejected acknowledgement', async () => {
        const field = controls();
        let reject;
        services.commit.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
        field('url').value = 'https://example.test/pending.jpg';
        field('url').handlers.change();
        await vi.waitFor(() => expect(services.commit).toHaveBeenCalledOnce());
        expect(field('url').disabled).toBe(true);
        expect(services.apply).not.toHaveBeenCalled();
        expect(value.panelBgImage).toBe('https://example.test/old.jpg');
        reject(new Error('Write rejected'));
        await vi.waitFor(() => expect(field('url').disabled).toBe(false));
        expect(field('url').value).toBe('https://example.test/old.jpg');
        expect(toastr.error).toHaveBeenCalledWith('Write rejected', 'Panel background was not saved');
        expect(services.apply).not.toHaveBeenCalled();
        expect(toastr.success).not.toHaveBeenCalled();
    });

    it('slider input is local only and change uses the revision from the first input', async () => {
        const field = controls();
        field('overlay').value = '30'; field('overlay').handlers.input();
        expect(field('overlay_val').textContent).toBe('30%');
        expect(value.panelBgOverlayStrength).toBe(55);
        expect(services.commit).not.toHaveBeenCalled();
        expect(services.apply).not.toHaveBeenCalled();
        revision++;
        field('overlay').handlers.change();
        await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
        expect(services.commit).toHaveBeenCalledWith({ panelBgOverlayStrength: 30 }, { expectedRevision: 4 });
        expect(field('overlay').value).toBe('55');
    });

    it('publishes a successful clear only after acknowledgement and rejects parallel UI operations', async () => {
        const field = controls();
        let finish;
        const realCommit = services.commit.getMockImplementation();
        services.commit.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(realCommit(...args)); }));
        field('clear').handlers.click();
        field('night_clear').handlers.click();
        await vi.waitFor(() => expect(services.commit).toHaveBeenCalledOnce());
        expect(services.apply).not.toHaveBeenCalled();
        finish();
        await vi.waitFor(() => expect(services.apply).toHaveBeenCalledOnce());
        expect(field('url').value).toBe('');
        expect(value.panelBgImage).toBe('');
        expect(value.agentPanelBgImage).toBe('/media/agent.jpg');
    });

    it('has no flat settings or runtime bridge authority', () => {
        for (const path of ['../src/features/panel-background-controller.js', '../src/ui/panel/panel-background-controls.js']) {
            const source = readFileSync(new URL(path, import.meta.url), 'utf8');
            expect(source).not.toContain('getSettings');
            expect(source).not.toContain('saveSettingsFields');
            expect(source).not.toContain('runtime-bridge');
        }
    });
});

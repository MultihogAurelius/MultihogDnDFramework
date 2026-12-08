import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const store = vi.hoisted(() => ({ read: vi.fn(), active: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: store.read, getActiveDatabaseCampaignId: store.active }));
import {
    PANEL_BG_AGENT_KEYS,
    PANEL_BG_TRACKER_KEYS,
    getPanelBgConfig,
    applyTrackerThemeToDom,
    applyPanelBackgroundToDom,
    refreshDayNightCycleFromCurrentMemo,
    refreshDayNightCycleFromMemo,
} from '../src/ui/panel/panel-appearance.js';

describe('panel appearance settings', () => {
    it('uses the correct tracker and agent storage keys', () => {
        expect(PANEL_BG_TRACKER_KEYS.dayKey).toBe('panelBgImage');
        expect(PANEL_BG_AGENT_KEYS.dayKey).toBe('agentPanelBgImage');
    });

    it('falls back to one supplied image and clamps overlay strength', () => {
        const config = getPanelBgConfig({
            panelBgImage: 'day-image',
            panelBgImageNight: '',
            panelBgOverlayStrength: 150,
        }, PANEL_BG_TRACKER_KEYS);

        expect(config).toEqual({
            daySrc: 'day-image',
            nightSrc: 'day-image',
            strength: 1,
            hasImage: true,
        });
    });
});

describe('committed panel appearance rendering', () => {
    let settings, panel, agent, slot, editor;
    function element(classes = []) {
        const names = new Set(classes);
        const properties = new Map();
        return {
            classList: { add: name => names.add(name), remove: name => names.delete(name),
                contains: name => names.has(name), toggle: (name, enabled) => enabled ? names.add(name) : names.delete(name),
                [Symbol.iterator]: () => names[Symbol.iterator]() },
            style: { setProperty: (key, value) => properties.set(key, value), removeProperty: key => properties.delete(key) },
            properties, names,
        };
    }
    beforeEach(() => {
        vi.clearAllMocks();
        settings = { enabled: true, trackerTheme: 'rt-theme-hacker', dayNightCycleEnabled: true,
            panelBgImage: '/media/day.jpg', panelBgImageNight: '/media/night.jpg', panelBgOverlayStrength: 40 };
        store.read.mockImplementation(component => ({ revision: 7, value: component === 'tracker'
            ? { currentMemo: '[TIME]Current: 9:00 PM, Day 1[/TIME]' } : structuredClone(settings) }));
        store.active.mockReturnValue('campaign-id');
        panel = element(['rpg-tracker-panel', 'rt-theme-native', 'unrelated', 'rt-phase-dawn']);
        agent = element(['rpg-tracker-agent-panel', 'rt-detached-panel', 'rt-theme-native']);
        slot = { innerHTML: '' }; editor = null;
        vi.stubGlobal('HTMLElement', Object);
        vi.stubGlobal('document', { body: element(),
            getElementById: id => ({ 'rpg-tracker-panel': panel, 'rpg-tracker-agent': agent,
                'rt-daynight-badge-slot': slot, 'rpg-tracker-memo': editor })[id],
            querySelectorAll: selector => selector === '.rpg-tracker-panel' ? [panel, agent] : [agent],
        });
        agent.parentElement = document.body;
    });
    afterEach(() => vi.unstubAllGlobals());

    it('uses committed configuration and campaign memo, preserving unrelated classes', () => {
        applyTrackerThemeToDom();
        expect(panel.names.has('rt-theme-hacker')).toBe(true);
        expect(panel.names.has('rt-theme-native')).toBe(false);
        expect(panel.names.has('unrelated')).toBe(true);
        expect(panel.names.has('rt-phase-night')).toBe(true);
        expect(panel.names.has('rt-phase-dawn')).toBe(false);
        expect(slot.innerHTML).toContain('rt-sky-night');
        expect(panel.properties.get('--rt-user-bg-image')).toBe('url("/media/day.jpg")');
        expect(panel.properties.get('--rt-bg-overlay-strength')).toBe('0.4');
        expect(store.read).toHaveBeenCalledWith('tracker', { fields: ['currentMemo'] });
    });

    it('keeps local raw memo preview decorative and handles no campaign without a tracker read', () => {
        editor = { value: '[TIME]Current: 12:05 PM, Day 1[/TIME]' };
        refreshDayNightCycleFromCurrentMemo();
        expect(panel.names.has('rt-phase-midday')).toBe(true);
        expect(store.read.mock.calls.every(([component]) => component === 'global-config')).toBe(true);
        editor = null; store.active.mockReturnValue(null);
        refreshDayNightCycleFromCurrentMemo();
        expect(slot.innerHTML).toBe('');
        expect(panel.names.has('rt-daynight-active')).toBe(false);
        expect(store.read.mock.calls.every(([component]) => component === 'global-config')).toBe(true);
    });

    it('restores a saved Light theme and brightness without loading a campaign', () => {
        settings.trackerTheme = 'rt-theme-light';
        settings.lightThemeBrightness = 83;
        store.active.mockReturnValue(null);
        applyTrackerThemeToDom();
        expect(document.body.names.has('rt-theme-light-active')).toBe(true);
        expect(document.body.properties.get('--rt-light-brightness')).toBe('83%');
        expect(panel.names.has('rt-theme-light')).toBe(true);
        expect(agent.names.has('rt-theme-light')).toBe(true);
        applyTrackerThemeToDom('rt-theme-native');
        expect(document.body.names.has('rt-theme-light-active')).toBe(false);
        expect(panel.names.has('rt-theme-light')).toBe(false);
    });

    it('swaps night backdrops even when decorative tint is disabled and clears empty backgrounds', () => {
        settings.dayNightCycleEnabled = false;
        refreshDayNightCycleFromMemo('[TIME]Current: 1:30 AM, Day 1[/TIME]');
        expect(panel.names.has('rt-daynight-active')).toBe(false);
        expect(panel.names.has('rt-bg-night-phase')).toBe(true);
        expect(slot.innerHTML).toBe('');
        applyPanelBackgroundToDom();
        settings.panelBgImage = ''; settings.panelBgImageNight = '';
        applyPanelBackgroundToDom();
        expect(panel.names.has('rt-has-bg-image')).toBe(false);
        expect(panel.properties.size).toBe(0);
        expect(agent.names.has('rt-has-bg-image')).toBe(false);
    });

    it('contains no settings facade or runtime bridge and fails closed before startup', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-appearance.js', import.meta.url), 'utf8');
        expect(source).not.toContain('getSettings');
        expect(source).not.toContain('runtime-bridge');
        store.read.mockImplementation(() => { throw new Error('State not loaded'); });
        expect(() => applyTrackerThemeToDom()).toThrow('State not loaded');
        expect(panel.names.has('rt-theme-native')).toBe(true);
    });
});

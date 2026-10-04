import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { appStateClient } from '../../../app-state-client.js';
import { bindCompletionPresetDropdown } from '../completion-preset-dropdown.js';

describe('Multihog Chat Completion preset bootstrap', () => {
    let ready;
    let listeners;
    let context;
    let dropdown;
    let names;
    beforeEach(() => {
        ready = false;
        listeners = [];
        names = [];
        dropdown = {
            0: {}, options: [], handlers: {}, selected: '', disabled: false,
            empty() { this.options = []; return this; },
            append(option) { this.options.push(option); return this; },
            val(value) { if (value === undefined) return this.selected; this.selected = value; return this; },
            prop(key, value) { this[key] = value; return this; },
            on: vi.fn(function (event, callback) { this.handlers[event] = callback; return this; }),
        };
        context = { getPresetManager: vi.fn(() => ({ getAllPresets: () => names })) };
        vi.spyOn(appStateClient, 'startupReady', 'get').mockImplementation(() => ready);
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(callback => { listeners.push(callback); return () => {}; });
        vi.spyOn(globalThis.SillyTavern, 'getContext').mockImplementation(() => context);
        vi.stubGlobal('$', value => value === '<option></option>' ? {
            val(value) { this.value = value; return this; },
            text(value) { this.label = value; return this; },
        } : dropdown);
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('defers until native settings load and uses the latest selection and callback exactly once', () => {
        const first = vi.fn();
        const latest = vi.fn();
        bindCompletionPresetDropdown('#presets', 'Old', first);
        bindCompletionPresetDropdown('#presets', 'Narrator', latest);
        expect(context.getPresetManager).not.toHaveBeenCalled();
        expect(dropdown.disabled).toBe(true);
        expect(listeners).toHaveLength(1);
        names = ['Narrator', 'Tracker'];
        ready = true;
        listeners[0]();
        expect(context.getPresetManager).toHaveBeenCalledWith('openai');
        expect(dropdown.options.map(option => option.value)).toEqual(['', 'Narrator', 'Tracker']);
        expect(dropdown.selected).toBe('Narrator');
        expect(dropdown.disabled).toBe(false);
        expect(latest).not.toHaveBeenCalled();
        dropdown.val('Tracker');
        dropdown.handlers['change.multihogPreset']();
        expect(latest).toHaveBeenCalledWith('Tracker');
        expect(first).not.toHaveBeenCalled();
        bindCompletionPresetDropdown('#presets', 'Narrator', latest);
        expect(dropdown.on).toHaveBeenCalledTimes(2);
    });

    it('binds immediately after startup and preserves an unavailable saved preset without writing', () => {
        ready = true;
        names = ['Narrator', 'Narrator'];
        const save = vi.fn();
        bindCompletionPresetDropdown('#presets', 'Unavailable', save, '-- Use Profile Preset --');
        expect(dropdown.options.map(option => option.value)).toEqual(['', 'Narrator', 'Unavailable']);
        expect(dropdown.options[0].label).toBe('-- Use Profile Preset --');
        expect(dropdown.selected).toBe('Unavailable');
        expect(save).not.toHaveBeenCalled();
        expect(listeners).toEqual([]);
    });

    it('refreshes newly created presets on focus without resetting the selection', () => {
        ready = true;
        names = ['Narrator'];
        const save = vi.fn();
        bindCompletionPresetDropdown('#presets', 'Narrator', save);
        names = ['Narrator', 'New preset'];
        dropdown.handlers['focus.multihogPreset']();
        expect(dropdown.options.map(option => option.value)).toEqual(['', 'Narrator', 'New preset']);
        expect(dropdown.selected).toBe('Narrator');
        expect(save).not.toHaveBeenCalled();
        dropdown.val('New preset');
        dropdown.handlers['focus.multihogPreset']();
        expect(dropdown.selected).toBe('New preset');
        expect(save).not.toHaveBeenCalled();
    });

    it('does not fall back to another API when the Chat Completion manager is unavailable', () => {
        ready = true;
        context.getPresetManager.mockReturnValue(null);
        bindCompletionPresetDropdown('#presets', 'Saved', vi.fn());
        expect(context.getPresetManager).toHaveBeenCalledExactlyOnceWith('openai');
        expect(dropdown.selected).toBe('Saved');
        expect(dropdown.disabled).toBe(false);
    });

    it('routes every Connections and character-creation preset selector through the readiness-aware binder', () => {
        const connections = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const creator = readFileSync(new URL('../character-creation-connection.js', import.meta.url), 'utf8');
        expect(connections).not.toContain('getAllPresets');
        expect(connections).not.toContain('presetManager: pm');
        expect(connections).toContain('bindCompletionPresetDropdown($(ui.preset),');
        expect(connections).toContain('bindCompletionPresetDropdown(combatPresetSelect,');
        expect(connections).toContain('for (const definition of AGENT_CONNECTION_SETUPS.filter(');
        expect(creator).toContain('bindCompletionPresetDropdown(preset,');
        expect(creator).not.toContain('getAllPresets');
    });
});

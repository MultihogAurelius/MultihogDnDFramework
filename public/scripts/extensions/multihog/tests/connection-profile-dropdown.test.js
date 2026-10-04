import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { tryBindConnectionProfileDropdown } from '../connection-profile-dropdown.js';

describe('SQLite generation profile dropdown', () => {
    let ready, listeners, dropdown, handlers, fetchSpy;
    beforeEach(() => {
        ready = false; listeners = []; handlers = {};
        dropdown = { 0: {}, length: 1, options: [], selected: '', disabled: false,
            prop(key, value) { if (key === 'disabled') this.disabled = value; return this; },
            val(value) { if (value === undefined) return this.selected; this.selected = value; return this; },
            empty() { this.options = []; return this; },
            append(option) { this.options.push(option); return this; },
            on(name, fn) { handlers[name] = fn; return this; },
        };
        vi.spyOn(appStateClient, 'startupReady', 'get').mockImplementation(() => ready);
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(fn => { listeners.push(fn); return () => {}; });
        vi.stubGlobal('$', vi.fn(selector => typeof selector === 'string' && selector.startsWith('<')
            ? { val(value) { this.value = value; return this; }, text(value) { this.label = value; return this; } } : dropdown));
        vi.spyOn(globalThis.SillyTavern, 'getContext').mockReturnValue({
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            get extensionSettings() { throw new Error('Extension settings must not be read'); },
        });
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({
            profiles: [{ id: 'saved-id', name: 'Narrator' }, { id: 'st-utility-test', name: 'Internal' }],
        }) });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    const settled = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

    it('defers reads until startup, binds once, and keeps immutable IDs', async () => {
        const old = vi.fn(), latest = vi.fn();
        expect(tryBindConnectionProfileDropdown('#profiles', 'old', old)).toBe(true);
        tryBindConnectionProfileDropdown('#profiles', 'saved-id', latest);
        expect(fetchSpy).not.toHaveBeenCalled(); expect(listeners).toHaveLength(1);
        ready = true; listeners[0](); await settled();
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('/api/multihog/profiles', {
            headers: { 'X-CSRF-Token': 'test' }, cache: 'no-store',
        });
        expect(dropdown.selected).toBe('saved-id'); expect(dropdown.disabled).toBe(false);
        expect(dropdown.options.map(option => option.value)).toEqual(['', 'saved-id']);
        handlers['change.multihogProfile']();
        expect(latest).toHaveBeenCalledWith('saved-id'); expect(old).not.toHaveBeenCalled();
    });

    it('keeps missing old selections visible without guessing or falling back', async () => {
        ready = true; const change = vi.fn();
        tryBindConnectionProfileDropdown('#profiles', 'old-cm-id', change); await settled();
        expect(dropdown.selected).toBe('old-cm-id');
        expect(dropdown.options.at(-1).label).toContain('Unavailable saved profile');
        expect(change).not.toHaveBeenCalled();
    });

    it('fails closed on read failure and can retry without changing the selection', async () => {
        ready = true; fetchSpy.mockRejectedValueOnce(new Error('offline'));
        const change = vi.fn();
        tryBindConnectionProfileDropdown('#profiles', 'saved-id', change); await settled();
        expect(dropdown.disabled).toBe(false);
        expect(dropdown.options[0].label).toContain('focus this selector to retry');
        handlers['change.multihogProfile']();
        expect(change).not.toHaveBeenCalled();
        handlers['focus.multihogProfile'](); await settled();
        expect(dropdown.disabled).toBe(false); expect(dropdown.selected).toBe('saved-id');
    });

    it('only requests the first-party profile repository', async () => {
        ready = true; tryBindConnectionProfileDropdown('#profiles', '', vi.fn()); await settled();
        expect(fetchSpy.mock.calls.every(([url]) => url === '/api/multihog/profiles')).toBe(true);
    });
});

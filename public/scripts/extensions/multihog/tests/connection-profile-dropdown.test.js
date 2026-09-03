import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { tryBindConnectionProfileDropdown } from '../connection-profile-dropdown.js';
import { checkConnectionProfilesActive, getConnectionProfiles } from '../llm-client.js';

describe('Multihog connection profile bootstrap', () => {
    let ready;
    let listeners;
    let context;
    let dropdown;
    beforeEach(() => {
        ready = false;
        listeners = [];
        dropdown = { 0: {}, length: 1, prop: vi.fn(), val: vi.fn() };
        context = { extensionSettings: { disabledExtensions: [] },
            ConnectionManagerRequestService: { handleDropdown: vi.fn() } };
        vi.spyOn(appStateClient, 'startupReady', 'get').mockImplementation(() => ready);
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(listener => { listeners.push(listener); return () => {}; });
        vi.spyOn(globalThis.SillyTavern, 'getContext').mockImplementation(() => context);
        vi.stubGlobal('$', vi.fn(() => dropdown));
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('waits for native settings and binds saved profile IDs once without awaiting startup', () => {
        const first = vi.fn();
        const latest = vi.fn();
        expect(tryBindConnectionProfileDropdown('#profiles', 'old-id', first)).toBe(true);
        expect(tryBindConnectionProfileDropdown('#profiles', 'saved-id', latest)).toBe(true);
        expect(context.ConnectionManagerRequestService.handleDropdown).not.toHaveBeenCalled();
        expect(listeners).toHaveLength(1);
        context.extensionSettings.connectionManager = { profiles: [{ id: 'saved-id', name: 'Narrator' }] };
        ready = true;
        listeners[0]();
        const service = context.ConnectionManagerRequestService.handleDropdown;
        expect(service).toHaveBeenCalledOnce();
        expect(service.mock.calls[0].slice(0, 2)).toEqual(['#profiles', 'saved-id']);
        service.mock.calls[0][2]({ id: 'saved-id', name: 'Narrator' });
        expect(latest).toHaveBeenCalledWith('saved-id');
        expect(first).not.toHaveBeenCalled();
        expect(dropdown.prop).toHaveBeenLastCalledWith('disabled', false);
        tryBindConnectionProfileDropdown('#profiles', 'saved-id', latest);
        expect(service).toHaveBeenCalledOnce();
    });

    it('binds drawers opened after startup immediately', () => {
        ready = true;
        expect(tryBindConnectionProfileDropdown('#profiles', 'saved-id', vi.fn())).toBe(true);
        expect(context.ConnectionManagerRequestService.handleDropdown).toHaveBeenCalledOnce();
        expect(listeners).toEqual([]);
    });

    it('reads profile names from settings without probing DOM controls or running slash commands', async () => {
        context.extensionSettings.connectionManager = { profiles: [{ id: 'profile-id', name: 'Narrator' }] };
        expect(await checkConnectionProfilesActive()).toBe(true);
        expect(await getConnectionProfiles()).toEqual(['Narrator']);
        expect($).not.toHaveBeenCalled();
    });

    it('respects a disabled Connection Manager and missing profile settings', async () => {
        expect(await getConnectionProfiles()).toEqual([]);
        ready = true;
        context.extensionSettings.disabledExtensions = ['connection-manager'];
        context.extensionSettings.connectionManager = { profiles: [{ name: 'Hidden' }] };
        expect(await getConnectionProfiles()).toEqual([]);
        expect(tryBindConnectionProfileDropdown('#profiles', '', vi.fn())).toBe(false);
        expect(context.ConnectionManagerRequestService.handleDropdown).not.toHaveBeenCalled();
    });
});

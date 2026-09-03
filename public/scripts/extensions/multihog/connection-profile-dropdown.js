import { appStateClient } from '../../app-state-client.js';

const bindings = new WeakMap();

/** Bind native profile IDs after settings bootstrap, without waiting inside startup. */
export function tryBindConnectionProfileDropdown(selector, initialProfileId, onProfileIdChange) {
    const dropdown = $(selector);
    const element = dropdown[0];
    if (!element) return false;
    const existing = bindings.get(element);
    if (existing) {
        existing.initialProfileId = initialProfileId || '';
        existing.onChange = onProfileIdChange;
        if (existing.bound) dropdown.val(existing.initialProfileId);
        return true;
    }
    const binding = { initialProfileId: initialProfileId || '', onChange: onProfileIdChange, bound: false };
    const bind = () => {
        const context = SillyTavern.getContext();
        if (context.extensionSettings?.disabledExtensions?.includes('connection-manager')) return false;
        const service = context.ConnectionManagerRequestService;
        if (!service?.handleDropdown) return false;
        try {
            service.handleDropdown(selector, binding.initialProfileId, profile => binding.onChange(profile?.id || ''));
            binding.bound = true;
            dropdown.prop('disabled', false);
            return true;
        } catch (error) {
            console.warn(`[Multihog] Could not bind connection profiles for ${selector}:`, error);
            bindings.delete(element);
            return false;
        }
    };
    bindings.set(element, binding);
    if (!appStateClient.startupReady) {
        dropdown.prop('disabled', true);
        appStateClient.onStartupReady(() => {
            if (!bind()) {
                bindings.delete(element);
                dropdown.prop('disabled', false);
            }
        });
        return true;
    }
    if (bind()) return true;
    bindings.delete(element);
    return false;
}

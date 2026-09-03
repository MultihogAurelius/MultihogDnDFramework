import { appStateClient } from '../../app-state-client.js';

const bindings = new WeakMap();

/** Populate Chat Completion presets only after native settings are ready. Never await startup here. */
export function bindCompletionPresetDropdown(selector, initialPreset, onChange, emptyLabel = '-- Use Current Settings --') {
    const dropdown = $(selector);
    const element = dropdown[0];
    if (!element) return;
    const existing = bindings.get(element);
    if (existing) {
        Object.assign(existing, { selected: String(initialPreset || ''), onChange, emptyLabel });
        if (appStateClient.startupReady) existing.refresh();
        return;
    }
    const binding = { selected: String(initialPreset || ''), onChange, emptyLabel };
    binding.refresh = () => {
        // The active API may be Text Completion; these controls explicitly select Chat Completion presets.
        const manager = SillyTavern.getContext().getPresetManager?.('openai');
        const names = new Set(manager?.getAllPresets?.() || []);
        dropdown.empty().append($('<option></option>').val('').text(binding.emptyLabel));
        // An unavailable saved preset must not silently reset the user's configuration.
        if (binding.selected) names.add(binding.selected);
        for (const name of names) {
            if (name) dropdown.append($('<option></option>').val(name).text(name));
        }
        dropdown.val(binding.selected).prop('disabled', false);
    };
    bindings.set(element, binding);
    const bind = () => {
        binding.refresh();
        dropdown.on('focus.multihogPreset', () => {
            binding.selected = String(dropdown.val() || '');
            binding.refresh();
        });
        dropdown.on('change.multihogPreset', () => {
            binding.selected = String(dropdown.val() || '');
            binding.onChange(binding.selected);
        });
    };
    if (appStateClient.startupReady) bind();
    else {
        dropdown.prop('disabled', true);
        appStateClient.onStartupReady(bind);
    }
}

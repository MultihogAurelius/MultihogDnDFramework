import { appStateClient } from '../../app-state-client.js';
import { listGenerationProfiles, selectableGenerationProfiles } from '../../multihog/generation-profile-client.js';

const bindings = new WeakMap();

/** SQLite profile IDs only. Missing selections remain visible and fail closed. */
export function tryBindConnectionProfileDropdown(selector, initialProfileId, onProfileIdChange) {
    const dropdown = $(selector);
    const element = dropdown[0];
    if (!element) return false;
    const existing = bindings.get(element);
    if (existing) {
        existing.selected = String(initialProfileId || '');
        existing.onChange = onProfileIdChange;
        void existing.refresh();
        return true;
    }
    const binding = { selected: String(initialProfileId || ''), onChange: onProfileIdChange, busy: false, loaded: false };
    binding.refresh = async () => {
        if (!appStateClient.startupReady || binding.busy) return;
        binding.busy = true;
        try {
            const profiles = selectableGenerationProfiles(await listGenerationProfiles({
                headers: SillyTavern.getContext().getRequestHeaders?.() || {},
            }));
            dropdown.empty().append($('<option></option>').val('').text('-- Select saved profile --'));
            for (const profile of profiles) {
                dropdown.append($('<option></option>').val(profile.id).text(profile.name));
            }
            if (binding.selected && !profiles.some(profile => profile.id === binding.selected)) {
                dropdown.append($('<option></option>').val(binding.selected)
                    .text('Unavailable saved profile (' + binding.selected + ')'));
            }
            dropdown.val(binding.selected).prop('disabled', false);
            binding.loaded = true;
        } catch {
            binding.loaded = false;
            dropdown.empty().append($('<option></option>').val(binding.selected)
                .text('Profiles unavailable — focus this selector to retry'));
            dropdown.val(binding.selected).prop('disabled', false);
        } finally { binding.busy = false; }
    };
    bindings.set(element, binding);
    dropdown.prop('disabled', true);
    dropdown.on('focus.multihogProfile', () => { void binding.refresh(); });
    dropdown.on('change.multihogProfile', () => {
        if (!binding.loaded) return;
        binding.selected = String(dropdown.val() || '');
        binding.onChange(binding.selected);
    });
    if (appStateClient.startupReady) void binding.refresh();
    else appStateClient.onStartupReady(() => { void binding.refresh(); });
    return true;
}

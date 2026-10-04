import { getSettings } from './state-manager.js';
import { saveGlobalFields } from './src/state/sqlite-state-store.js';
import { tryBindConnectionProfileDropdown } from './connection-profile-dropdown.js';
import { bindCompletionPresetDropdown } from './completion-preset-dropdown.js';

/** Shared server-profile overlay for every onboarding character-creation path. */
export function getCharacterCreationConnectionSettings(baseSettings) {
    const s = baseSettings || getSettings();
    return {
        connectionSource: s.characterCreationConnectionSource || 'default',
        connectionProfileId: s.characterCreationConnectionProfileId || '',
        completionPresetId: s.characterCreationCompletionPresetId || '',
        maxTokens: s.maxTokens || 0,
        debugMode: !!s.debugMode,
    };
}

/** Bind only the fields owned by the shared Character Creation controls. */
export function bindCharacterCreationConnectionSettings(rootEl) {
    const drawer = rootEl?.querySelector('.rt-character-creation-connection-controls');
    if (!drawer || drawer.dataset.rtConnectionBound === '1') return;
    drawer.dataset.rtConnectionBound = '1';
    const s = getSettings();
    const source = drawer.querySelector('#rt-character-creation-connection-source');
    const profileGroup = drawer.querySelector('#rt-character-creation-profile-group');
    const preset = drawer.querySelector('#rt-character-creation-completion-preset');
    const persist = (key, value) => {
        getSettings()[key] = value;
        void saveGlobalFields([key]).catch(error => toastr.error(error.message, 'Connection save failed'));
    };
    const updatePanels = () => {
        if (profileGroup) profileGroup.style.display = source?.value === 'profile' ? '' : 'none';
    };
    if (source) {
        const saved = String(s.characterCreationConnectionSource || 'default');
        if (!['default', 'profile'].includes(saved)) {
            const option = document.createElement('option');
            option.value = saved; option.textContent = 'Unavailable legacy mode — choose Main API or Saved profile';
            source.append(option);
        }
        source.value = saved;
        source.addEventListener('change', () => {
            updatePanels();
            persist('characterCreationConnectionSource', source.value || 'default');
        });
    }
    updatePanels();
    tryBindConnectionProfileDropdown('#rt-character-creation-connection-profile',
        s.characterCreationConnectionProfileId, id => persist('characterCreationConnectionProfileId', id));
    bindCompletionPresetDropdown(preset, s.characterCreationCompletionPresetId,
        value => persist('characterCreationCompletionPresetId', value), '-- Keep profile / current samplers --');
}

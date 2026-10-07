import { commitGlobalValues, readStateComponent } from './src/state/sqlite-state-store.js';
import { tryBindConnectionProfileDropdown } from './connection-profile-dropdown.js';
import { bindCompletionPresetDropdown } from './completion-preset-dropdown.js';

/** Shared server-profile overlay for every onboarding character-creation path. */
const CONNECTION_FIELDS = Object.freeze(['characterCreationConnectionSource', 'characterCreationConnectionProfileId',
    'characterCreationCompletionPresetId', 'maxTokens', 'debugMode']);

export function getCharacterCreationConnectionSettings(baseSettings) {
    const s = baseSettings || readStateComponent('global-config', { fields: CONNECTION_FIELDS }).value;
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
    let view = readStateComponent('global-config', { fields: CONNECTION_FIELDS });
    drawer.dataset.rtConnectionBound = '1';
    const s = view.value;
    const source = drawer.querySelector('#rt-character-creation-connection-source');
    const profileGroup = drawer.querySelector('#rt-character-creation-profile-group');
    const preset = drawer.querySelector('#rt-character-creation-completion-preset');
    let queue = Promise.resolve();
    let failed = false;
    const persist = (key, value) => {
        queue = queue.then(async () => {
            if (failed) return;
            try {
                view = await commitGlobalValues({ [key]: value }, { expectedRevision: view.revision });
            } catch (error) {
                failed = true;
                drawer.querySelectorAll('input, select, button').forEach(control => { control.disabled = true; });
                toastr.error(`${error.message} Reload before editing.`, 'Connection save failed');
            }
        });
        return queue;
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

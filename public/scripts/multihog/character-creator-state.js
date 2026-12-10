import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { applyChatSetup } from '../extensions/multihog/src/state/chat-setup.js';
import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
const { modules: defaultModules } = buildDefaultSettings();
const preferences = ['onboardingGenre', 'onboardingLevel', 'onboardingGearTier', 'onboardingUseCombatScalingGuide', 'onboardingCreatePersona'];
export function createCharacterCreatorStateReader({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const panels = new Map();
    const local = (component, fields, chatId = identity().chatId) => {
        if (identity().state !== 'loaded' || !chatId || identity().chatId !== chatId) throw new Error('The character creation campaign is not loaded.');
        const view = read(component, { chatId, fields }); if (view.scopeId !== chatId) throw new Error('The character creation authority changed.'); return view.value;
    };
    return {
        preferences: fields => read('global-config', { fields: fields || preferences }).value,
        configuration: () => {
            const global = read('global-config', { fields: [...preferences, 'trackerModuleDatabase', 'gameSystemDatabase'] }).value;
            const campaign = local('campaign-config', ['modules', 'setup']);
            const scheduler = local('scheduler', ['useDdMmYyFormat', 'use24hTime', 'initialDate', 'initialTime']);
            // Creation needs prompt/template bodies, unlike the metadata-only module panel.
            const definitions = structuredClone({
                trackerModuleDatabase: global.trackerModuleDatabase,
                gameSystemDatabase: global.gameSystemDatabase,
            });
            applyChatSetup(definitions, campaign.setup);
            return Object.freeze({ ...Object.fromEntries(preferences.map(key => [key, global[key]])), ...scheduler,
                modules: Object.freeze({ ...defaultModules, ...campaign.modules }), customFields: definitions.customFields });
        },
        memo: chatId => local('tracker', ['currentMemo'], chatId).currentMemo || '',
        panelOpen: () => panels.get(identity().chatId) === true,
        setPanelOpen(open) {
            const { chatId } = identity(); if (!chatId) return; panels.delete(chatId); panels.set(chatId, Boolean(open));
            while (panels.size > 128) panels.delete(panels.keys().next().value);
        },
    };
}
const reader = createCharacterCreatorStateReader();
export const readCreatorPreferences = fields => reader.preferences(fields);
export const readCharacterCreationConfiguration = () => reader.configuration();
export const readCharacterCreationMemo = chatId => reader.memo(chatId);
export const isCharacterCreatorPanelOpen = () => reader.panelOpen();
export const setCharacterCreatorPanelOpen = open => reader.setPanelOpen(open);

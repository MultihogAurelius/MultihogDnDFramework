import { readStateComponent } from './src/state/sqlite-state-store.js';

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

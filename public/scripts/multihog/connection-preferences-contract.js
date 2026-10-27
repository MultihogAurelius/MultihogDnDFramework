import { AGENT_CONNECTION_SETUPS, applyConnectionSetupToAll } from '../extensions/multihog/src/state/connection-setups.js';

export const CONNECTION_PREFERENCE_FIELDS = Object.freeze([...AGENT_CONNECTION_SETUPS.flatMap(row => Object.values(row.settingsKeys)),
    'combatProfileAutoSwitch', 'combatConnectionProfileId', 'combatCompletionPresetId']);
const sourceKeys = new Set(AGENT_CONNECTION_SETUPS.map(row => row.settingsKeys.connectionSource));
const profileKeys = new Set([...AGENT_CONNECTION_SETUPS.map(row => row.settingsKeys.connectionProfileId), 'combatConnectionProfileId']);
export function validConnectionPreference(key, value) {
    if (!CONNECTION_PREFERENCE_FIELDS.includes(key)) return false;
    if (key === 'combatProfileAutoSwitch') return typeof value === 'boolean';
    if (sourceKeys.has(key)) return ['default', 'profile'].includes(value);
    return typeof value === 'string' && value.length <= (profileKeys.has(key) ? 160 : 256) && !/[\x00-\x1f]/.test(value);
}
export function invalidConnectionPreferences(value, changed) {
    return changed.some(key => CONNECTION_PREFERENCE_FIELDS.includes(key) && value[key] !== undefined && !validConnectionPreference(key, value[key]))
        ? 'Connection choices require a supported source, bounded profile/preset identifiers, and boolean combat policy.' : null;
}
export function copiedConnectionPreferences(values, sourceKey) {
    const draft = { ...values }, result = applyConnectionSetupToAll(draft, sourceKey);
    if (!result) throw new TypeError('Choose a supported source connection.');
    const source = AGENT_CONNECTION_SETUPS.find(row => row.key === sourceKey);
    if (values[source.settingsKeys.connectionSource] === 'profile' && !values[source.settingsKeys.connectionProfileId]) throw new TypeError('Choose a saved profile before applying it to all features.');
    const keys = AGENT_CONNECTION_SETUPS.filter(row => row.key !== sourceKey).flatMap(row => Object.values(row.settingsKeys));
    return { values: Object.fromEntries(keys.map(key => [key, draft[key]])), result };
}
export function selectableGenerationProfiles(profiles) {
    return profiles.filter(profile => !/^st-(?:connection$|agent-|utility-|combat-)/.test(profile.id));
}

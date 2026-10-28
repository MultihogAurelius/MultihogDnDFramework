export const RELATIONSHIP_PREFERENCE_FIELDS = Object.freeze(['npcRelationshipUpdateMode', 'npcRelationshipStateTrackerPrompt']);
export function validRelationshipPreference(key, value) {
    if (key === 'npcRelationshipUpdateMode') return value === 'state_tracker' || value === 'regex';
    return key === 'npcRelationshipStateTrackerPrompt' && typeof value === 'string' && value.length <= 256 * 1024;
}
export function invalidRelationshipPreferences(value, changed) {
    return changed.some(key => RELATIONSHIP_PREFERENCE_FIELDS.includes(key) && value[key] !== undefined && !validRelationshipPreference(key, value[key]))
        ? 'Invalid relationship instruction or update mode.' : null;
}
export function validateRelationshipPreferences(values) {
    if (!values || typeof values !== 'object' || Array.isArray(values)
        || Object.keys(values).length !== RELATIONSHIP_PREFERENCE_FIELDS.length
        || RELATIONSHIP_PREFERENCE_FIELDS.some(key => !validRelationshipPreference(key, values[key]))) {
        throw new TypeError('A valid relationship mode and instruction are required.');
    }
}

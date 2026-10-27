/** Bounded identity-section documents shared by the editor and server validator. */
export const SECTION_FIELDS = Object.freeze(['npcCoreSections', 'pcCoreSections', 'npcSectionPresets', 'pcSectionPresets',
    '_activePreset_npcSectionPresets', '_activePreset_pcSectionPresets']);
const safeName = value => typeof value === 'string' && value.length <= 128
    && !['__proto__', 'constructor', 'prototype'].includes(value) && !!value.trim();
export function validSections(value) {
    if (!Array.isArray(value) || !value.length || value.length > 128) return false;
    const ids = new Set();
    return value.every(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row) || !safeName(row.id) || ids.has(row.id)
            || !safeName(row.name)
            || (row.description !== undefined && (typeof row.description !== 'string' || row.description.length > 16000))
            || (row.icon !== undefined && (typeof row.icon !== 'string' || row.icon.length > 64))
            || (row.color !== undefined && (typeof row.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(row.color)))
            || (row.hiddenUntilSet !== undefined && typeof row.hiddenUntilSet !== 'boolean')) return false;
        ids.add(row.id); return true;
    });
}
export function validSectionPreference(key, value) {
    if (!SECTION_FIELDS.includes(key)) return false;
    if (key.startsWith('_activePreset_')) return value === '' || safeName(value);
    if (key.endsWith('CoreSections')) return validSections(value);
    return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 32
        && new TextEncoder().encode(JSON.stringify(value)).length <= 2 * 1024 * 1024
        && Object.entries(value).every(([name, sections]) => safeName(name) && validSections(sections));
}
export function invalidSectionPreferences(value, changed) {
    return changed.some(key => SECTION_FIELDS.includes(key) && value[key] !== undefined && !validSectionPreference(key, value[key]))
        ? 'Invalid identity sections or section presets.' : null;
}

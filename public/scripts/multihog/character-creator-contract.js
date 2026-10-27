export const CREATOR_FORM_FIELDS = Object.freeze(['characterCreatorDraft', 'onboardingLevel', 'onboardingGearTier', 'onboardingUseCombatScalingGuide',
    'onboardingGenre', 'onboardingPersonaWords', 'onboardingPersonaWordsCustom', 'onboardingSendStarterMessage', 'onboardingInstantActionRandomLevel',
    'onboardingCreatePersona', 'onboardingCreateSillyTavernPersona', 'onboardingCustomInstructions']);
export function validCreatorDraft(value) {
    return value === null || !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 64
        && new TextEncoder().encode(JSON.stringify(value)).length <= 128 * 1024
        && Object.entries(value).every(([key, value]) => !['__proto__', 'constructor', 'prototype'].includes(key)
            && ['string', 'boolean', 'number'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value)));
}
export function validCreatorPresets(rows) {
    if (!Array.isArray(rows) || rows.length > 32 || new TextEncoder().encode(JSON.stringify(rows)).length > 2 * 1024 * 1024) return false;
    const ids = new Set(), names = new Set();
    return rows.every(row => {
        const name = typeof row?.name === 'string' ? row.name.trim().toLocaleLowerCase() : '';
        if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 128 || ids.has(row.id) || !name || row.name.length > 128
            || names.has(name) || row.data === null || !validCreatorDraft(row.data)) return false;
        ids.add(row.id); names.add(name); return true;
    });
}
export function validCreatorFormValue(key, value) {
    if (key === 'characterCreatorDraft') return validCreatorDraft(value);
    if (key === 'onboardingCustomInstructions') return typeof value === 'string' && new TextEncoder().encode(value).length <= 64 * 1024;
    if (key === 'onboardingLevel') return value === 'none' || Number.isSafeInteger(value) && value >= 1 && value <= 1000;
    if (key === 'onboardingGearTier') return ['auto', 'none', 'mundane', 'low', 'standard', 'well_equipped', 'heroic'].includes(value);
    if (key === 'onboardingGenre') return ['', 'fantasy', 'realistic', 'scifi', 'horror'].includes(value);
    if (key === 'onboardingPersonaWords') return ['100', '150', '200', '300', '400', '500', '750', '1000', 'other'].includes(value);
    if (key === 'onboardingPersonaWordsCustom') return typeof value === 'string' && (value === '' || /^\d{1,4}$/.test(value) && Number(value) <= 5000);
    return ['onboardingUseCombatScalingGuide', 'onboardingSendStarterMessage', 'onboardingInstantActionRandomLevel',
        'onboardingCreatePersona', 'onboardingCreateSillyTavernPersona'].includes(key) && typeof value === 'boolean';
}
export function invalidCharacterCreatorConfiguration(value, changed) {
    if (changed.includes('characterCreatorPresets') && value.characterCreatorPresets !== undefined && !validCreatorPresets(value.characterCreatorPresets)) return 'Invalid or oversized character presets.';
    return changed.some(key => CREATOR_FORM_FIELDS.includes(key) && value[key] !== undefined && !validCreatorFormValue(key, value[key]))
        ? 'Invalid character creator draft or preferences.' : null;
}

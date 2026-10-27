/** Primitive presentation/prompt documents, independent of the mutable settings facade. */
const safeKey = key => typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_ -]{0,127}$/.test(key)
    && !['__proto__', 'constructor', 'prototype'].includes(key);
const dictionary = value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 1024;
const color = value => value === 'inherit' || typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export function categoryAppearanceDefaults(tag) {
    return { fontSize: ['TIME', 'INVENTORY'].includes(tag) ? 12 : 13, italic: false, bold: false,
        bullets: !['TIME', 'XP', 'QUESTS', 'SPELLS', 'CHARACTER', 'PARTY', 'COMBAT', 'ABILITIES'].includes(tag),
        bulletStyle: tag === 'INVENTORY' ? '▪' : '•', bulletColor: 'inherit', fontFamily: 'inherit', textColor: 'inherit' };
}
export function validCategoryAppearance(value) {
    if (!dictionary(value)) return false;
    return Object.entries(value).every(([tag, row]) => safeKey(tag) && dictionary(row)
        && Object.entries(row).every(([key, value]) => {
            if (key === 'fontSize') return Number.isSafeInteger(value) && value >= 8 && value <= 48;
            if (['italic', 'bold', 'bullets'].includes(key)) return typeof value === 'boolean';
            if (key === 'bulletStyle') return typeof value === 'string' && value.length <= 16;
            if (['bulletColor', 'textColor'].includes(key)) return color(value);
            if (key === 'fontFamily') return ['inherit', 'sans-serif', 'serif', 'monospace'].includes(value);
            return true; // Preserve unknown presentation metadata; no implicit migration.
        }));
}
export function invalidModuleEditorConfiguration(value, changed) {
    if (changed.includes('categoryRenderOptions') && value.categoryRenderOptions !== undefined && !validCategoryAppearance(value.categoryRenderOptions)) return 'Invalid category appearance.';
    for (const key of ['stockPrompts', 'modulePageSizes']) {
        const rows = value[key];
        if (!changed.includes(key) || rows === undefined) continue;
        if (!dictionary(rows) || Object.entries(rows).some(([name, value]) => !safeKey(name)
            || (key === 'stockPrompts' ? typeof value !== 'string' || value.length > 256 * 1024
                : !Number.isSafeInteger(value) || value < 1 || value > 99))) return 'Invalid module prompt or pagination.';
    }
    return null;
}

import { DEFAULT_MAP_THEME, MAP_THEME_FIELDS, resolveMapThemePreset, normalizeMapTheme } from '../extensions/multihog/src/state/map-themes.js';

const colors = new Set(MAP_THEME_FIELDS.map(row => row.key));
const fail = message => { throw Object.assign(new Error(message), { code: 'INVALID_MAP_THEME', status: 400 }); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nameValid = value => typeof value === 'string' && value === value.trim() && !!value && value.length <= 80
    && !['__proto__', 'constructor', 'prototype'].includes(value) && !/[\x00-\x1f]/.test(value);
export function validMapThemeImage(value) {
    return typeof value === 'string' && (value === '' || /^\/api\/multihog\/images\/media\/[a-f0-9]{64}$/.test(value)
        || (value.length <= 4096 && /^https?:\/\//i.test(value))
        || (value.length <= 12 * 1024 * 1024 && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)));
}
export function validateMapThemePatch(values) {
    if (!object(values) || !Object.keys(values).length) fail('Explicit map theme fields are required.');
    for (const [key, value] of Object.entries(values)) {
        if (colors.has(key)) { if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) fail('Map colors must be six-digit hex values.'); }
        else if (key === 'backgroundImage') { if (!validMapThemeImage(value)) fail('Use a bounded image URL, managed reference, or uploaded image.'); }
        else if (key === 'backgroundImageStrength') { if (!Number.isSafeInteger(value) || value < 0 || value > 100) fail('Overlay strength must be between zero and 100.'); }
        else fail('Unknown map theme field.');
    }
}
export function validateMapThemeIntent(operation) {
    const fields = { patch: ['values'], load: ['presetId'], save: ['name', 'overwrite'], delete: ['name'] };
    if (!object(operation) || !Object.hasOwn(fields, operation.type)
        || Object.keys(operation).some(key => key !== 'type' && !fields[operation.type].includes(key))
        || fields[operation.type].some(key => !Object.hasOwn(operation, key))) fail('An explicit map theme intent is required.');
    if (operation.type === 'patch') validateMapThemePatch(operation.values);
    else if (operation.type === 'load') {
        if (typeof operation.presetId !== 'string' || operation.presetId.length > 88) fail('A bounded preset identity is required.');
    } else {
        if (!nameValid(operation.name)) fail('A bounded preset name is required.');
        if (operation.type === 'save' && typeof operation.overwrite !== 'boolean') fail('Explicit preset overwrite intent is required.');
    }
}
export function prepareMapThemeIntent(current, operation) {
    validateMapThemeIntent(operation);
    const presets = current.savedMapThemePresets || {}, operations = [];
    let presetId = current.activeMapThemePresetId ?? 'factory:ember', name;
    function setTheme(theme) {
        for (const [key, value] of Object.entries(theme)) {
            const normalized = colors.has(key) ? value.toLowerCase() : value;
            if (normalized === (current.mapTheme?.[key] ?? DEFAULT_MAP_THEME[key])) continue;
            operations.push(normalized === DEFAULT_MAP_THEME[key] ? { type: 'delete', path: ['mapTheme', key] }
                : { type: 'set', path: ['mapTheme', key], value: normalized });
        }
    }
    if (operation.type === 'patch') { setTheme(operation.values); presetId = ''; }
    else if (operation.type === 'load') {
        const theme = resolveMapThemePreset(operation.presetId, presets); if (!theme) fail('The selected map theme no longer exists.');
        setTheme(theme); presetId = operation.presetId;
    } else {
        name = operation.name;
        const existing = Object.keys(presets).find(key => key.toLowerCase() === name.toLowerCase());
        if (operation.type === 'save') {
            if (existing && !operation.overwrite) fail('The map theme preset already exists.');
            if (!existing && Object.keys(presets).length >= 100) fail('At most 100 map theme presets may be retained.');
            if (existing && existing !== name) operations.push({ type: 'delete', path: ['savedMapThemePresets', existing] });
            operations.push({ type: 'set', path: ['savedMapThemePresets', name], value: normalizeMapTheme(current.mapTheme) });
            presetId = `user:${name}`;
        } else {
            if (!Object.hasOwn(presets, name)) fail('The selected map theme no longer exists.');
            operations.push({ type: 'delete', path: ['savedMapThemePresets', name] });
            if (presetId === `user:${name}`) presetId = '';
        }
    }
    if (presetId !== (current.activeMapThemePresetId ?? 'factory:ember')) operations.push(presetId === 'factory:ember'
        ? { type: 'delete', path: 'activeMapThemePresetId' } : { type: 'set', path: 'activeMapThemePresetId', value: presetId });
    return { operations, presetId, ...(name ? { name } : {}) };
}
export function validMapThemeAcknowledgement(result, operation, context) {
    const before = context.globalView.revision, chatId = context.chat?.chatId || '';
    return result?.ok === true && result.chatId === chatId && result.type === operation.type
        && Number.isSafeInteger(result.revisions?.['global-config']) && result.revisions['global-config'] >= before && result.revisions['global-config'] <= before + 1
        && (!chatId || result.revisions?.['campaign-config'] === context.campaignView.revision)
        && typeof result.presetId === 'string' && result.presetId.length <= 88
        && (operation.type !== 'patch' || result.presetId === '')
        && (operation.type !== 'load' || result.presetId === operation.presetId)
        && (!['save', 'delete'].includes(operation.type) || result.name === operation.name)
        && (operation.type !== 'save' || result.presetId === `user:${operation.name}`);
}
export function invalidMapThemeConfiguration(value, changed) {
    try {
        if (changed.some(key => ['activeMapThemePresetId', 'savedMapThemePresets'].includes(key)) && value.activeMapThemePresetId !== undefined) {
            const id = value.activeMapThemePresetId;
            if (typeof id !== 'string' || id.length > 88 || (id && !resolveMapThemePreset(id, value.savedMapThemePresets))) fail('The active map theme preset must exist.');
        }
        for (const root of ['mapTheme', 'savedMapThemePresets']) {
            if (!changed.includes(root) || value[root] === undefined) continue;
            if (!object(value[root])) fail('Map themes must be bounded objects.');
            const themes = root === 'mapTheme' ? [value[root]] : Object.values(value[root]);
            if (root === 'savedMapThemePresets' && (themes.length > 100 || Object.keys(value[root]).some(name => !nameValid(name)))) fail('At most 100 named map theme presets may be retained.');
            for (const theme of themes) {
                if (!object(theme)) fail('A map theme object is required.');
                const known = Object.fromEntries(Object.entries(theme).filter(([key]) => Object.hasOwn(DEFAULT_MAP_THEME, key)));
                if (Object.keys(known).length) validateMapThemePatch(known);
            }
            if (new TextEncoder().encode(JSON.stringify(value[root])).length > 1024 * 1024) fail('Map theme configuration exceeds 1 MiB.');
        }
    } catch (error) { return error.message; }
    return null;
}

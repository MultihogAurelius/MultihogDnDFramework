import {
    FACTORY_PORTRAIT_PROMPT_PRESETS, DEFAULT_PORTRAIT_PROMPT_PRESET_ID,
    getDefaultPortraitNpcSystemPrompt, getDefaultPortraitCharacterSystemPrompt,
    getDefaultPortraitLocationSystemPrompt, findShippedPortraitLocationPresetId,
    resolveFactoryPortraitPromptBundle, getFactoryPortraitPromptPresetNameSet,
} from '../extensions/multihog/src/state/portrait-prompts.js';

export const PORTRAIT_TEXT_FIELDS = Object.freeze(['portraitNpcSystemPrompt', 'portraitCharacterSystemPrompt', 'portraitLocationSystemPrompt']);
export const PORTRAIT_PROMPT_FIELDS = Object.freeze([...PORTRAIT_TEXT_FIELDS, 'portraitPromptWordTarget',
    'portraitLocationIncludePresentNpcs', 'activePortraitPromptPresetId', 'savedPortraitPromptPresets']);
export const PORTRAIT_PROMPT_READ_FIELDS = Object.freeze([...PORTRAIT_PROMPT_FIELDS, 'portraitAutoGenerateSceneView']);
export const PORTRAIT_PROMPT_CONTROLS = Object.freeze([
    ['rpg_portrait_npc_system_prompt', 'portraitNpcSystemPrompt', 'text'],
    ['rpg_portrait_character_system_prompt', 'portraitCharacterSystemPrompt', 'text'],
    ['rpg_portrait_location_system_prompt', 'portraitLocationSystemPrompt', 'text'],
    ['rpg_portrait_prompt_word_target', 'portraitPromptWordTarget', 'number', 1, 2000, 200],
    ['rpg_portrait_location_include_present_npcs', 'portraitLocationIncludePresentNpcs', 'portrait-npcs'],
]);
export { FACTORY_PORTRAIT_PROMPT_PRESETS };
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length <= 256 * 1024;
const validName = name => typeof name === 'string' && name === name.trim() && name.length > 0 && name.length <= 100
    && !['__proto__', 'constructor', 'prototype'].includes(name) && !getFactoryPortraitPromptPresetNameSet().has(name.toLowerCase());
function validBundle(bundle) {
    return record(bundle) && Object.keys(bundle).every(key => ['npcSystemPrompt', 'characterSystemPrompt', 'locationSystemPrompt', 'includePresentNpcs', 'wordTarget'].includes(key))
        && ['npcSystemPrompt', 'characterSystemPrompt', 'locationSystemPrompt'].every(key => bundle[key] === undefined || text(bundle[key]))
        && (bundle.includePresentNpcs === undefined || typeof bundle.includePresentNpcs === 'boolean')
        && (bundle.wordTarget === undefined || Number.isSafeInteger(bundle.wordTarget) && bundle.wordTarget >= 1 && bundle.wordTarget <= 2000);
}
export function validPortraitPromptValue(key, value) {
    if (PORTRAIT_TEXT_FIELDS.includes(key)) return text(value);
    if (key === 'portraitPromptWordTarget') return Number.isSafeInteger(value) && value >= 1 && value <= 2000;
    if (key === 'portraitLocationIncludePresentNpcs') return typeof value === 'boolean';
    if (key === 'activePortraitPromptPresetId') return typeof value === 'string' && value.length <= 160;
    if (key === 'savedPortraitPromptPresets') return record(value) && Object.keys(value).length <= 32
        && Object.entries(value).every(([name, bundle]) => validName(name) && validBundle(bundle))
        && new TextEncoder().encode(JSON.stringify(value)).length <= 2 * 1024 * 1024;
    return false;
}
export function invalidPortraitPromptConfiguration(value, changed) {
    return changed.some(key => PORTRAIT_PROMPT_FIELDS.includes(key) && value[key] !== undefined && !validPortraitPromptValue(key, value[key]))
        ? 'Portrait prompts and saved styles must use bounded, valid values.' : null;
}

function bundleChanges(bundle) {
    const changes = {};
    for (const [short, key] of [['npcSystemPrompt', 'portraitNpcSystemPrompt'], ['characterSystemPrompt', 'portraitCharacterSystemPrompt'],
        ['locationSystemPrompt', 'portraitLocationSystemPrompt'], ['includePresentNpcs', 'portraitLocationIncludePresentNpcs'], ['wordTarget', 'portraitPromptWordTarget']]) {
        if (bundle[short] !== undefined) changes[key] = bundle[short];
    }
    return changes;
}

/** Derive only the owning fields after earlier text edits have drained. Never reads textarea values. */
export function portraitPromptIntent(state, intent) {
    if (!record(intent)) throw new TypeError('A portrait prompt intent is required.');
    let changes;
    if (intent.type === 'include-npcs') {
        if (typeof intent.enabled !== 'boolean') throw new TypeError('A boolean NPC choice is required.');
        if (state.portraitAutoGenerateSceneView) throw new Error('Real-Time Mode owns the present-NPC option.');
        changes = { portraitLocationIncludePresentNpcs: intent.enabled };
        const current = state.portraitLocationSystemPrompt || '', style = findShippedPortraitLocationPresetId(current);
        if (!current.trim() || style) changes.portraitLocationSystemPrompt = getDefaultPortraitLocationSystemPrompt(intent.enabled,
            style || state.activePortraitPromptPresetId || DEFAULT_PORTRAIT_PROMPT_PRESET_ID);
    } else if (intent.type === 'reset') {
        if (!PORTRAIT_TEXT_FIELDS.includes(intent.field)) throw new TypeError('A portrait prompt field is required.');
        const value = intent.field === 'portraitNpcSystemPrompt' ? getDefaultPortraitNpcSystemPrompt()
            : intent.field === 'portraitCharacterSystemPrompt' ? getDefaultPortraitCharacterSystemPrompt()
                : getDefaultPortraitLocationSystemPrompt(Boolean(state.portraitLocationIncludePresentNpcs));
        changes = { [intent.field]: value, activePortraitPromptPresetId: '' };
    } else if (intent.type === 'factory') {
        if (!FACTORY_PORTRAIT_PROMPT_PRESETS.some(preset => preset.id === intent.id)) throw new TypeError('Unknown factory portrait style.');
        changes = { ...bundleChanges(resolveFactoryPortraitPromptBundle(intent.id, Boolean(state.portraitLocationIncludePresentNpcs))), activePortraitPromptPresetId: intent.id };
    } else if (['load', 'save', 'delete'].includes(intent.type)) {
        if (!validName(intent.name)) throw new TypeError('Use a non-factory portrait style name of 1–100 characters.');
        const library = structuredClone(state.savedPortraitPromptPresets || {});
        if (intent.type === 'load') {
            if (!Object.hasOwn(library, intent.name) || !validBundle(library[intent.name])) throw new Error('The saved portrait style no longer exists or is invalid.');
            changes = { ...bundleChanges(library[intent.name]), activePortraitPromptPresetId: `user:${intent.name}` };
        } else if (intent.type === 'delete') {
            delete library[intent.name];
            changes = { savedPortraitPromptPresets: library,
                ...(state.activePortraitPromptPresetId === `user:${intent.name}` ? { activePortraitPromptPresetId: '' } : {}) };
        } else {
            const bundle = { npcSystemPrompt: state.portraitNpcSystemPrompt || '', characterSystemPrompt: state.portraitCharacterSystemPrompt || '',
                locationSystemPrompt: state.portraitLocationSystemPrompt || '', includePresentNpcs: Boolean(state.portraitLocationIncludePresentNpcs), wordTarget: state.portraitPromptWordTarget ?? 200 };
            if (Object.hasOwn(library, intent.name) && !intent.overwrite && JSON.stringify(library[intent.name]) !== JSON.stringify(bundle)) {
                throw new Error('This portrait style already exists. Confirm overwrite first.');
            }
            library[intent.name] = bundle;
            changes = { savedPortraitPromptPresets: library, activePortraitPromptPresetId: `user:${intent.name}` };
        }
    } else throw new TypeError('Unknown portrait prompt intent.');
    if (Object.entries(changes).some(([key, value]) => !validPortraitPromptValue(key, value))) throw new TypeError('Portrait style limits exceeded or values are invalid.');
    return changes;
}

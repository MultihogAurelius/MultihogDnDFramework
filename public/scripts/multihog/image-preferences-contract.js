import { findShippedPortraitLocationPresetId, getDefaultPortraitLocationSystemPrompt } from '../extensions/multihog/src/state/portrait-prompts.js';

export const IMAGE_PREFERENCE_CONTROLS = Object.freeze([
    ['rpg_tracker_enable_portraits', 'enablePortraits', 'image-toggle'],
    ['rpg_tracker_npc_portraits', 'npcPortraits', 'image-toggle'],
    ['rpg_tracker_location_images', 'locationImages', 'image-toggle'],
    ['rpg_tracker_portrait_auto_apply_location_background', 'portraitAutoApplyLocationBackground', 'image-toggle'],
    ['rpg_portrait_generator_source', 'portraitGeneratorSource', 'image-choice', ['pollinations', 'native']],
    ['rpg_tracker_portrait_skip_prompt', 'portraitSkipPromptDialog', 'image-toggle'],
    ['rpg_tracker_hide_image_gen_toasts', 'hideImageGenToasts', 'image-toggle'],
    ['rpg_tracker_portrait_use_story_lookback', 'portraitUseStoryLookback', 'image-toggle'],
    ['rpg_tracker_portrait_story_lookback', 'portraitStoryLookback', 'number', 0, 100, 5],
    ['rpg_tracker_portrait_auto_player', 'portraitAutoGeneratePlayer', 'image-toggle'],
    ['rpg_tracker_portrait_auto_party', 'portraitAutoGenerateParty', 'image-toggle'],
    ['rpg_tracker_portrait_auto_enemies', 'portraitAutoGenerateEnemies', 'image-toggle'],
    ['rpg_tracker_portrait_auto_npcs', 'portraitAutoGenerateNpcs', 'image-toggle'],
    ['rpg_tracker_portrait_auto_locations', 'portraitAutoGenerateLocations', 'image-toggle'],
    ['rpg_tracker_portrait_auto_scene_view', 'portraitAutoGenerateSceneView', 'image-toggle'],
    ['rpg_tracker_portrait_realtime_trigger', 'portraitRealtimeTriggerMode', 'image-choice', ['location_enter', 'location_change', 'every_n_outputs']],
    ['rpg_tracker_portrait_realtime_every_n', 'portraitRealtimeEveryNOutputs', 'number', 1, Number.MAX_SAFE_INTEGER, 1],
]);
export const IMAGE_PREFERENCE_FIELDS = Object.freeze([...new Set([...IMAGE_PREFERENCE_CONTROLS.map(([, key]) => key),
    'portraitRegenerateVisitedLocations', 'portraitLocationIncludePresentNpcs', 'portraitLocationSystemPrompt', 'activePortraitPromptPresetId', 'agentImmersionMode'])]);
export function validImagePreferenceValue(key, value) {
    const control = IMAGE_PREFERENCE_CONTROLS.find(([, field]) => key === field);
    if (control?.[2] === 'image-choice') return control[3].includes(value);
    if (control?.[2] === 'number') return Number.isSafeInteger(value) && value >= control[3] && value <= control[4];
    return typeof value === 'boolean';
}
export function invalidImagePreferences(value, changed) {
    return changed.some(key => IMAGE_PREFERENCE_FIELDS.includes(key)
        && !['portraitLocationSystemPrompt', 'activePortraitPromptPresetId'].includes(key)
        && value[key] !== undefined && !validImagePreferenceValue(key, value[key])) ? 'Invalid image preference value.' : null;
}
/** All coupled flags come from the committed global view after pending inputs drain. */
export function imagePreferenceChange(state, { key, value } = {}) {
    if (!IMAGE_PREFERENCE_CONTROLS.some(([, field]) => field === key) || !validImagePreferenceValue(key, value)) throw new TypeError('A valid owning image preference is required.');
    const changes = { [key]: value };
    if (key === 'npcPortraits' && !value) changes.portraitAutoGenerateNpcs = false;
    if (key === 'portraitAutoGenerateNpcs' && value && state.npcPortraits === false) throw new Error('Enable NPC portraits before automatic NPC art.');
    if (key === 'locationImages' && !value) Object.assign(changes, { portraitAutoGenerateLocations: false, portraitAutoGenerateSceneView: false,
        portraitRegenerateVisitedLocations: false, portraitLocationIncludePresentNpcs: false, agentImmersionMode: false });
    if (key === 'portraitAutoGenerateLocations' && value) {
        if (state.portraitAutoGenerateSceneView) throw new Error('Disable Real-Time Mode before Lorebook Locations automatic art.');
        Object.assign(changes, { locationImages: true, portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false });
    }
    if (key === 'portraitAutoGenerateSceneView') {
        changes.portraitRegenerateVisitedLocations = value;
        if (value) {
            Object.assign(changes, { portraitAutoGenerateLocations: false, locationImages: true, portraitLocationIncludePresentNpcs: true });
            const current = state.portraitLocationSystemPrompt || '', style = findShippedPortraitLocationPresetId(current);
            if (!current.trim() || style) changes.portraitLocationSystemPrompt = getDefaultPortraitLocationSystemPrompt(true, style || state.activePortraitPromptPresetId);
        }
    }
    return changes;
}

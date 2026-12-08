/** Read-only view synchronization. Preference normalization belongs to explicit writes. */
export const LOCATION_IMAGE_CONTROL_FIELDS = Object.freeze([
    'portraitAutoGenerateSceneView', 'portraitAutoGenerateLocations', 'locationImages',
    'portraitLocationIncludePresentNpcs', 'portraitRealtimeTriggerMode', 'portraitRealtimeEveryNOutputs', 'portraitAutoApplyLocationBackground',
]);

export function syncLocationImageControls(settings, { root = globalThis.document, syncSceneUi = () => {}, isPending = () => false, isBusy = () => false } = {}) {
    const get = id => root?.querySelector?.(`#${id}`) || root?.getElementById?.(id);
    const realTimeOn = !!settings.portraitAutoGenerateSceneView;
    const imagesEnabled = realTimeOn || !!settings.locationImages || !!settings.portraitAutoGenerateLocations;
    const lorebookAutoOn = !realTimeOn && !!settings.portraitAutoGenerateLocations;
    const mainCb = get('rpg_tracker_location_images');
    if (mainCb) mainCb.checked = imagesEnabled;

    const syncCheckbox = (id, checked, disabled) => {
        const el = get(id);
        if (el) {
            el.disabled = !!disabled || isBusy(el);
            el.checked = !!checked;
        }
    };

    // Auto-gen locations requires Show Location Images; RT mode is always toggleable (enables location images when turned on).
    syncCheckbox('rpg_tracker_portrait_auto_locations', lorebookAutoOn, !imagesEnabled || realTimeOn);
    syncCheckbox('rpg_tracker_portrait_auto_scene_view', realTimeOn, false);
    // Keep this available as an emergency kill switch. Turning location images
    // off also stops and disables any active Real-Time generation.
    syncCheckbox('rpg_tracker_location_images', imagesEnabled, false);
    syncCheckbox('rpg_tracker_portrait_auto_apply_location_background', settings.portraitAutoApplyLocationBackground, !imagesEnabled);
    syncCheckbox('rpg_portrait_location_include_present_npcs', imagesEnabled && (realTimeOn || !!settings.portraitLocationIncludePresentNpcs), !imagesEnabled || realTimeOn);

    const triggerMode = settings.portraitRealtimeTriggerMode || 'location_change';
    const everyN = Math.max(1, Number(settings.portraitRealtimeEveryNOutputs) || 1);
    const triggerSelect = get('rpg_tracker_portrait_realtime_trigger');
    if (triggerSelect && !isPending('portraitRealtimeTriggerMode')) triggerSelect.value = triggerMode;
    const everyNInput = get('rpg_tracker_portrait_realtime_every_n');
    if (everyNInput && !isPending('portraitRealtimeEveryNOutputs')) everyNInput.value = String(everyN);

    const triggerGroup = get('rpg_loc_realtime_trigger_group');
    const everyNWrap = get('rpg_loc_realtime_every_n_wrap');
    if (triggerGroup) triggerGroup.style.display = realTimeOn ? '' : 'none';
    if (everyNWrap) everyNWrap.style.display = realTimeOn && triggerMode === 'every_n_outputs' ? 'flex' : 'none';

    const standardCore = get('rpg_loc_images_standard_core');
    const realtimeGroup = get('rpg_loc_images_realtime_group');
    const realtimeNote = get('rpg_loc_realtime_active_note');
    const realtimeBadge = get('rpg_loc_realtime_badge');
    if (standardCore) standardCore.style.display = realTimeOn ? 'none' : '';
    if (realtimeBadge) realtimeBadge.style.display = realTimeOn ? 'inline-flex' : 'none';
    if (realtimeNote) {
        realtimeNote.style.display = realTimeOn ? 'block' : 'none';
        if (realTimeOn) {
            const notes = {
                location_enter: 'Generate once when entering a place that has no scene image yet. Open Visuals/Map in the Lorebook Agent to view scene art.',
                location_change: 'Regenerate whenever the location changes (including revisits). Open Visuals/Map in the Lorebook Agent to view scene art.',
                every_n_outputs: `Regenerate on location change, and also every ${everyN} chat output${everyN === 1 ? '' : 's'}. Open Visuals/Map in the Lorebook Agent to view scene art.`,
            };
            realtimeNote.textContent = notes[triggerMode] || notes.location_change;
        }
    }
    if (realtimeGroup) realtimeGroup.classList.toggle('rt-loc-realtime-active', realTimeOn);

    syncSceneUi();
}


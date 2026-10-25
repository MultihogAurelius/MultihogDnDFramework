import { runtimeState } from '../../app/runtime-state.js';
import { loadAdventureCompanionForChat } from '../../../adventure-companion.js';
import { readAcknowledgedChatLoadState } from '../../../../../multihog/chat-load-state.js';
import { renderEvolutionScheduleStatus, renderWorldScheduleStatus } from '../../../../../multihog/schedule-status.js';
import { refreshNativeScheduleControls } from '../../../../../multihog/native-schedule-controls.js';

/** Applies the active SQLite campaign document to dependent UI. */
export function createChatStateLoader({
    syncTimeFormatSettingsUi,
    readChatLoadState = readAcknowledgedChatLoadState,
    isAgentPanelVisible,
    refreshOrderList,
    renderRouter = () => {},
    resetAutoGenerationTracking,
    scheduleAgentManifestRefresh,
    scheduleAutoApply,
    syncLocationImageDependentUi,
    syncMemoView,
    syncNpcPortraitDependentUi,
}) {
    return function loadChatState(chatId) {
    if (!chatId) return false;
    const s = readChatLoadState(chatId);
    resetAutoGenerationTracking();
    // SQLite has already loaded the requested campaign into the live campaign
    // view. Re-run the dependent UI/application steps without creating a second
    // browser-side campaign copy.
    syncTimeFormatSettingsUi(s);

    // Update settings UI inputs if rendered
    $('#rpg_world_progression_skeleton_factions').val(s.worldProgressionSkeletonFactions ?? 4);
    $('#rpg_world_progression_skeleton_locations').val(s.worldProgressionSkeletonLocations ?? 4);
    $('#rpg_world_progression_skeleton_conflicts').val(s.worldProgressionSkeletonConflicts ?? 3);
    $('#rpg_world_progression_skeleton_atmosphere').val(s.worldProgressionSkeletonAtmosphereSummary);
    $('#rpg_world_progression_skeleton_atmosphere_lookback').val(s.worldProgressionSkeletonAtmosphereLookback);
    $('#rpg_world_progression_skeleton_use_existing').prop('checked', !!s.worldProgressionSkeletonUseExisting);
    $('#rpg_world_progression_skeleton_use_lorebooks').prop('checked', !!s.worldProgressionSkeletonUseLorebooks);
    $('#rpg_world_progression_skeleton_lorebook_filter_group').toggle(!!s.worldProgressionSkeletonUseLorebooks);
    $('#rpg_world_progression_skeleton_lorebook_only').prop('checked', !!s.worldProgressionSkeletonLorebookOnly);
    $('#rpg_world_progression_skeleton_lorebook_only').prop('disabled', !s.worldProgressionSkeletonUseLorebooks);
    $('#rpg_world_progression_skeleton_lorebook_only_row').css({
        opacity: s.worldProgressionSkeletonUseLorebooks ? '1' : '0.45',
        pointerEvents: s.worldProgressionSkeletonUseLorebooks ? 'auto' : 'none',
    });
    const lorebookOnlyActive = !!s.worldProgressionSkeletonUseLorebooks && !!s.worldProgressionSkeletonLorebookOnly;
    $('#rpg_world_progression_skeleton_counts').css({
        opacity: lorebookOnlyActive ? '0.4' : '1',
        pointerEvents: lorebookOnlyActive ? 'none' : 'auto',
    }).find('input').prop('disabled', lorebookOnlyActive);
    if (s.worldProgressionSkeletonUseLorebooks) void runtimeState.refreshSkeletonLorebookList();
    $('#rpg_world_progression_exclusion_list').val(s.worldProgressionExclusionList);
    refreshNativeScheduleControls();
    $('#rt-agent-world-locations').val(s.worldProgressionLocationsPerReport ?? 3);
    $('#rpg_world_progression_location_randomize').prop('checked', s.worldProgressionLocationRandomize !== false);
    $('#rpg_map_evolution_world_report_lookback').val(s.mapEvolutionWorldReportLookback ?? 5);

    // Sync portrait connection settings UI
    $('#rpg_portrait_generator_source').val(s.portraitGeneratorSource || 'pollinations');
    $('#rpg_tracker_pollinations_group').toggle((s.portraitGeneratorSource || 'native') === 'pollinations');
    $('#rpg_tracker_portrait_skip_prompt').prop('checked', !!s.portraitSkipPromptDialog);
    $('#rpg_tracker_hide_image_gen_toasts').prop('checked', !!s.hideImageGenToasts);
    $('#rpg_tracker_portrait_auto_party').prop('checked', !!s.portraitAutoGenerateParty);
    $('#rpg_tracker_portrait_auto_player').prop('checked', !!s.portraitAutoGeneratePlayer);
    $('#rpg_tracker_portrait_auto_enemies').prop('checked', !!s.portraitAutoGenerateEnemies);
    $('#rpg_tracker_portrait_auto_npcs').prop('checked', !!s.portraitAutoGenerateNpcs);
    $('#rpg_tracker_portrait_auto_locations').prop('checked', !!s.portraitAutoGenerateLocations);
    $('#rpg_tracker_portrait_auto_scene_view').prop('checked', !!s.portraitAutoGenerateSceneView);
    $('#rpg_tracker_location_images').prop('checked', !!s.locationImages);
    syncNpcPortraitDependentUi(s);
    syncLocationImageDependentUi(s);
    $('#rpg_tracker_show_total_value').prop('checked', s.showTotalInventoryValue !== false);
    $('#rpg_tracker_inventory_worth_mode').val(s.inventoryWorthMode || 'hover');
    $('#rpg_portrait_connection_source').val(s.portraitConnectionSource || 'default');
    $('#rpg_portrait_connection_profile').val(s.portraitConnectionProfileId || '');
    $('#rpg_portrait_completion_preset').val(s.portraitCompletionPresetId || '');

    // Sync world progression connection settings UI
    $('#rpg_world_connection_source').val(s.worldConnectionSource || 'default');
    $('#rpg_world_connection_profile').val(s.worldConnectionProfileId || '');
    $('#rpg_world_completion_preset').val(s.worldCompletionPresetId || '');

    $('#rpg_gs_wizard_connection_source').val(s.gameSystemWizardConnectionSource || 'default');
    $('#rpg_gs_wizard_connection_profile').val(s.gameSystemWizardConnectionProfileId || '');
    $('#rpg_gs_wizard_completion_preset').val(s.gameSystemWizardCompletionPresetId || '');

    // Toggle container visibilities
    $('#rpg_portrait_profile_group').toggle(s.portraitConnectionSource === 'profile');

    $('#rpg_world_profile_group').toggle(s.worldConnectionSource === 'profile');


    $('#rpg_gs_wizard_profile_group').toggle(s.gameSystemWizardConnectionSource === 'profile');

    const wpPosSelect = $('#rpg_world_progression_injection_position');
    const wpPosition = s.worldProgressionInjectionPosition ?? 4;
    const wpRole = s.worldProgressionInjectionRole ?? 0;
    const wpRoleAttr = wpPosition === 4 ? String(wpRole) : '';
    wpPosSelect.find(`option[value="${wpPosition}"][data-role="${wpRoleAttr}"]`).prop('selected', true);

    $('#rpg_world_progression_injection_depth').val(s.worldProgressionInjectionDepth ?? 3);

    if (wpPosition === 4) {
        $('#rpg_world_progression_injection_depth_container').show();
    } else {
        $('#rpg_world_progression_injection_depth_container').hide();
    }

    // Toggle container visibilities
    // Sync World Progression timing readouts for this chat
    {
        renderWorldScheduleStatus();
        renderEvolutionScheduleStatus();

        // Sync consolidation fields
        $('#rpg_world_progression_consolidate_enabled').prop('checked', !!s.worldProgressionConsolidateEnabled);
        $('#rpg_world_progression_consolidate_interval').val(s.worldProgressionConsolidateInterval ?? 7);
        if (s.worldProgressionConsolidateEnabled) {
            $('#rpg_world_progression_consolidate_interval_container').show();
        } else {
            $('#rpg_world_progression_consolidate_interval_container').hide();
        }
    }

    runtimeState.historyViewIndex = -1;

    const dp = document.getElementById('rpg-tracker-delta-content');
    if (dp) dp.innerHTML = s.lastDelta || '<span class="delta-empty">No changes yet.</span>';

    refreshOrderList();
    syncMemoView();
    runtimeState.syncSettingsUi();
    scheduleAutoApply();

    // Refresh Lorebook Agent UI
    void renderRouter();
    scheduleAgentManifestRefresh();
    document.dispatchEvent(new CustomEvent('rt_lore_history_changed', { detail: { source: 'chat-load' } }));

    if (typeof runtimeState.refreshImmersionView === 'function') {
        void runtimeState.refreshImmersionView().catch(() => {});
    }
    runtimeState.syncAgentImmersionUi();
    if (isAgentPanelVisible()) void runtimeState.refreshLorebookAgentViews();

    void runtimeState.updateSkeletonStatus();


    // Adventure Companion transcript belongs to this campaign document.
    loadAdventureCompanionForChat(chatId);

    return true;

    };
}

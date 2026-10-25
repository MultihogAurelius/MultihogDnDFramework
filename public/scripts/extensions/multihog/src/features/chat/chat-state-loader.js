import { runtimeState } from '../../app/runtime-state.js';
import { loadAdventureCompanionForChat } from '../../../adventure-companion.js';
import { readAcknowledgedChatLoadState } from '../../../../../multihog/chat-load-state.js';
import { renderEvolutionScheduleStatus, renderWorldScheduleStatus } from '../../../../../multihog/schedule-status.js';
import { refreshNativeScheduleControls } from '../../../../../multihog/native-schedule-controls.js';
import { refreshNativeAgentConfiguration } from '../../../../../multihog/native-agent-configuration.js';
import { refreshSkeletonSourceControls } from '../../../../../multihog/skeleton-source-controls.js';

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

    refreshNativeScheduleControls();
    refreshNativeAgentConfiguration();
    void refreshSkeletonSourceControls();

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

    renderWorldScheduleStatus();
    renderEvolutionScheduleStatus();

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

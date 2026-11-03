import { refreshSettingsView } from '../../../../../multihog/settings-view.js';
import { updateSkeletonStatus } from '../../../../../multihog/skeleton-status-view.js';
import { refreshLorebookAgentViewsNow } from '../../../../../multihog/agent-view-refresh.js';
import { refreshImmersionView, syncAgentImmersionUi } from '../../ui/panel/panel-scene-view.js';
import { resetTrackerHistorySelection } from '../../../../../multihog/tracker-history-selection.js';
import { loadAdventureCompanionForChat } from '../../../adventure-companion.js';
import { readAcknowledgedChatLoadState } from '../../../../../multihog/chat-load-state.js';
import { renderEvolutionScheduleStatus, renderWorldScheduleStatus } from '../../../../../multihog/schedule-status.js';
import { refreshNativeScheduleControls } from '../../../../../multihog/native-schedule-controls.js';
import { refreshNativeAgentConfiguration } from '../../../../../multihog/native-agent-configuration.js';
import { refreshCalendarConfiguration } from '../../../../../multihog/calendar-configuration.js';
import { refreshSkeletonSourceControls } from '../../../../../multihog/skeleton-source-controls.js';

/** Applies the active SQLite campaign document to dependent UI. */
export function createChatStateLoader({
    readChatLoadState = readAcknowledgedChatLoadState,
    isAgentPanelVisible,
    refreshOrderList,
    renderRouter = () => {},
    resetAutoGenerationTracking,
    scheduleAgentManifestRefresh,
    scheduleAutoApply,
    syncMemoView,
}) {
    return function loadChatState(chatId) {
    if (!chatId) return false;
    const s = readChatLoadState(chatId);
    resetAutoGenerationTracking();
    // SQLite has already loaded the requested campaign into the live campaign
    // view. Re-run the dependent UI/application steps without creating a second
    // browser-side campaign copy.
    refreshCalendarConfiguration();

    refreshNativeScheduleControls();
    refreshNativeAgentConfiguration();
    void refreshSkeletonSourceControls();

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

    resetTrackerHistorySelection();

    const dp = document.getElementById('rpg-tracker-delta-content');
    if (dp) dp.innerHTML = s.lastDelta || '<span class="delta-empty">No changes yet.</span>';

    refreshOrderList();
    syncMemoView();
    refreshSettingsView();
    scheduleAutoApply();

    // Refresh Lorebook Agent UI
    void renderRouter();
    scheduleAgentManifestRefresh();
    document.dispatchEvent(new CustomEvent('rt_lore_history_changed', { detail: { source: 'chat-load' } }));

    void refreshImmersionView().catch(() => {});
    syncAgentImmersionUi();
    if (isAgentPanelVisible()) void refreshLorebookAgentViewsNow();

    void updateSkeletonStatus();


    // Adventure Companion transcript belongs to this campaign document.
    loadAdventureCompanionForChat(chatId);

    return true;

    };
}

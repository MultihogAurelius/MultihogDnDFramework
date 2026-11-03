import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { bindNativeNarratorOptions } from './narrator-options.js';
import { refreshPanelBackgroundControls } from '../extensions/multihog/src/ui/panel/panel-background-controls.js';
import { refreshNativeAgentConfiguration } from './native-agent-configuration.js';
import { hasPollinationsKey } from '../extensions/multihog/portraits.js';
import { refreshConnectionControls } from './connection-controls.js';
import { applyMapEvolutionTickSettingsToUi } from './evolution-site-controls.js';
import { refreshMapThemeControls } from './map-theme-controls.js';
import { renderRuntimeStatus } from './runtime-status.js';
import { refreshSkeletonSourceControls } from './skeleton-source-controls.js';
import { renderWorldScheduleStatus, renderEvolutionScheduleStatus } from './schedule-status.js';
import { refreshPromptConfigurationViews } from './prompt-configuration-views.js';
import { updateCyoaStyle } from './cyoa-style.js';

/** Refresh mounted settings from their acknowledged owners; never writes configuration. */
export function refreshSettingsView(root = globalThis.document) {
    if (!root?.getElementById('rt-settings-overlay')) return false;
    const state = readStateComponent('global-config', { fields: ['animateAllCustomBarChanges', 'experimentalNpcImport'] }).value;
    bindNativeNarratorOptions(root);
    refreshPanelBackgroundControls(root);
    refreshNativeAgentConfiguration(root);
    const keyInput = root.getElementById('rpg_tracker_pollinations_key');
    if (keyInput) { keyInput.value = ''; keyInput.placeholder = hasPollinationsKey() ? 'Stored securely' : 'sk_… or pk_…'; }
    refreshConnectionControls(root);
    applyMapEvolutionTickSettingsToUi();
    refreshMapThemeControls(root);
    renderRuntimeStatus(root);
    for (const [id, checked] of [['rpg_tracker_animate_all_custom_bars', state.animateAllCustomBarChanges],
        ['rpg_tracker_npc_card_import', state.experimentalNpcImport]]) {
        const input = root.getElementById(id); if (input) input.checked = Boolean(checked);
    }
    void refreshSkeletonSourceControls(root);
    renderWorldScheduleStatus(root);
    renderEvolutionScheduleStatus(root);
    refreshPromptConfigurationViews(root);
    updateCyoaStyle();
    return true;
}

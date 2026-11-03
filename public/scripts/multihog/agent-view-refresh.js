import { getPanelContentMode } from './panel-content-mode.js';
import { refreshCampaignRecordsView } from '../extensions/multihog/src/ui/panel/campaign-records-controller.js';
import { refreshNativeAgentConfiguration } from './native-agent-configuration.js';
import { refreshImmersionView, syncAgentImmersionUi } from '../extensions/multihog/src/ui/panel/panel-scene-view.js';

export function isAgentPanelVisible() {
    const el = document.getElementById('rpg-tracker-agent');
    if (!el) return false;
    const isDetached = localStorage.getItem('rpg_tracker_agent_detached') === 'true';
    if (isDetached) return el.style.display !== 'none';
    return getPanelContentMode() === 'agent';
}

export async function refreshAgentManifestIfVisible() {
    if (!isAgentPanelVisible()) return;
    await refreshCampaignRecordsView();
}

export function scheduleAgentManifestRefresh(force = false) {
    if (!force && !isAgentPanelVisible()) return;
    void refreshCampaignRecordsView().catch(() => { });
}

export async function refreshAgentManifestNow() {
    await refreshLorebookAgentViewsNow();
}

export async function refreshLorebookAgentViewsNow(opts = {}) {
    refreshNativeAgentConfiguration();
    if (!isAgentPanelVisible()) {
        // Still probe the mapped site so Visuals/Map is ready on first open.
        await refreshImmersionView().catch(() => {});
        syncAgentImmersionUi();
        return;
    }
    const source = opts.forceLayoutRefresh ? 'layout-toggle' : 'auto';
    await refreshCampaignRecordsView(source);
    syncAgentImmersionUi();
}

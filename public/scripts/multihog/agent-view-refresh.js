import { getPanelContentMode } from './panel-content-mode.js';
import { runtimeState } from '../extensions/multihog/src/app/runtime-state.js';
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
    if (typeof runtimeState.refreshAgentManifest === 'function') await runtimeState.refreshAgentManifest();
}

export function scheduleAgentManifestRefresh(force = false) {
    if (!force && !isAgentPanelVisible()) return;
    void runtimeState.refreshAgentManifest().catch(() => { });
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
    await runtimeState.refreshAgentManifest(source);
    syncAgentImmersionUi();
}

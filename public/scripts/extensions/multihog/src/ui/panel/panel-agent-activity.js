import { runtimeState } from '../../app/runtime-state.js';
import { isLocationMappingEnabled } from '../../state/section-enabled.js';
import { lorebookAgentTurnsUntilDue, mapUpdaterMessagesUntilDue } from '../../features/generation/agent-cadence.js';

function getActiveLoreHistoryScope(settings = {}) {
    const chatId = runtimeState.currentChatId
        || (typeof SillyTavern !== 'undefined' ? SillyTavern.getContext()?.chatId : null)
        || null;
    return {
        chatId,
        campaignPrefix: settings.routerCampaignPrefix || '',
    };
}

/** Wires Lorebook Agent history, active-key refresh, and last-run status controls. */
export function wireAgentActivity({
    agentPanel,
    captureRouterLoreState,
    getChat,
    getSettings,
    reapplyRouterPass,
    refreshManifest,
    rollbackRouterPass,
}) {
    const agentNavBack = /** @type {HTMLButtonElement|null} */ (agentPanel.querySelector('#rt-agent-nav-back'));
    const agentNavFwd = /** @type {HTMLButtonElement|null} */ (agentPanel.querySelector('#rt-agent-nav-fwd'));
    const agentNavLabel = /** @type {HTMLElement|null} */ (agentPanel.querySelector('#rt-agent-nav-label'));
    let history = [];

    const renderAgentNav = () => {
        const undoLen = history.filter(item => item.applied).length;
        const redoLen = history.filter(item => !item.applied).length;
        if (agentNavBack) agentNavBack.disabled = undoLen === 0;
        if (agentNavFwd) agentNavFwd.disabled = redoLen === 0;
        if (agentNavLabel) {
            if (redoLen === 0) {
                agentNavLabel.textContent = '[ LIVE ]';
                agentNavLabel.title = 'Lorebook is at current live state';
            } else {
                agentNavLabel.textContent = `[ -${redoLen} ]`;
                agentNavLabel.title = `Rolled back ${redoLen} agent pass${redoLen !== 1 ? 'es' : ''} — use → to redo`;
            }
            agentNavLabel.classList.remove('clickable');
        }
    };

    let historyRequest = 0;
    const syncAgentNav = () => {
        const request = ++historyRequest;
        void captureRouterLoreState().then(result => {
            if (request !== historyRequest) return;
            history = Array.isArray(result?.history) ? result.history : [];
            renderAgentNav();
        }).catch(error => {
            if (request !== historyRequest) return;
            console.warn('[RPG Tracker] Could not refresh lorebook history:', error);
            history = [];
            renderAgentNav();
        });
        renderAgentNav();
    };

    if (agentNavBack) {
        agentNavBack.addEventListener('click', async () => {
            if (!history.some(item => item.applied)) return;
            agentNavBack.disabled = true;
            if (agentNavFwd) agentNavFwd.disabled = true;
            try {
                const ok = await rollbackRouterPass();
                if (!ok) toastr.error('No undoable Lorebook Agent pass was available.', 'Lorebook Agent');
            } catch (error) {
                console.error('[RPG Tracker] Lorebook undo failed:', error);
                toastr.error('Lorebook undo failed.', 'Lorebook Agent');
            }
            syncAgentNav();
            await refreshManifest('rollback');
        });
    }

    if (agentNavFwd) {
        agentNavFwd.addEventListener('click', async () => {
            if (!history.some(item => !item.applied)) return;
            if (agentNavBack) agentNavBack.disabled = true;
            agentNavFwd.disabled = true;
            const ok = await reapplyRouterPass();
            if (!ok) toastr.error('No Lorebook Agent pass was available to redo.', 'Lorebook Agent');
            syncAgentNav();
            await refreshManifest('redo');
        });
    }

    // updateUndoLabel kept as alias so existing call-sites still compile
    const updateUndoLabel = syncAgentNav;
    // ── Active Keys Refresh Button & Toggle ────────────────────────────────
    const keysToggleBtn = agentPanel.querySelector('#rt-agent-keys-toggle');
    if (keysToggleBtn) {
        keysToggleBtn.addEventListener('click', (e) => {
            if (e.target.closest('#rt-agent-keys-refresh')) {
                return;
            }
            const s = getSettings();
            s.agentKeysCollapsed = !s.agentKeysCollapsed;
            localStorage.setItem('rpg_tracker_agent_keys_collapsed', String(s.agentKeysCollapsed));

            const keysContainer = agentPanel.querySelector('#rt-agent-router-active-keys');
            const chevron = agentPanel.querySelector('#rt-agent-keys-chevron');
            if (keysContainer) {
                keysContainer.style.display = s.agentKeysCollapsed ? 'none' : 'flex';
            }
            if (chevron) {
                chevron.style.transform = s.agentKeysCollapsed ? 'rotate(-90deg)' : '';
            }
        });
    }

    const keysRefreshBtn = agentPanel.querySelector('#rt-agent-keys-refresh');
    if (keysRefreshBtn) {
        keysRefreshBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            keysRefreshBtn.querySelector('i')?.classList.add('fa-spin');
            await runtimeState.renderRouterUI();
            if (typeof runtimeState.refreshAgentManifest === 'function') {
                await runtimeState.refreshAgentManifest('manual-button');
            }
            keysRefreshBtn.querySelector('i')?.classList.remove('fa-spin');
        });
    }

    updateUndoLabel();

    // ── Last Run status display ────────────────────────────────────────────
    const lastRunEl = agentPanel.querySelector('#rt-agent-last-run');
    function formatLastRunRelative(epochMs) {
        if (!epochMs) return 'never';
        const sec = Math.floor((Date.now() - epochMs) / 1000);
        if (sec < 45) return 'just now';
        const min = Math.floor(sec / 60);
        if (min < 60) return `${min}m ago`;
        const hr = Math.floor(min / 60);
        if (hr < 24) return `${hr}h ago`;
        return `${Math.floor(hr / 24)}d ago`;
    }
    function syncLastRunDisplay() {
        if (!lastRunEl) return;
        const s = getSettings();
        const chat = getChat();
        const runEvery = Math.max(1, Number(s.routerRunEvery) || 1);
        const lastRunAt = s.routerLastRunAt || 0;
        const parts = [`Last run: ${formatLastRunRelative(lastRunAt)}`];
        if (runEvery > 1) {
            const nextIn = lorebookAgentTurnsUntilDue(chat, s);
            parts.push(`Next in: ${nextIn} msg${nextIn !== 1 ? 's' : ''}`);
        }
        if (s.mapUpdaterEnabled !== false && isLocationMappingEnabled(s)) {
            const mapEvery = Math.max(1, Number(s.mapUpdaterRunEvery) || 1);
            if (mapEvery > 1) {
                const mapNext = mapUpdaterMessagesUntilDue(chat, s);
                parts.push(`Map in: ${mapNext} msg${mapNext !== 1 ? 's' : ''}`);
            } else {
                parts.push('Map: every turn');
            }
        }
        lastRunEl.textContent = parts.join(' · ');
    }
    syncLastRunDisplay();

    document.addEventListener('rt_lore_agent_updated', async (event) => {
        // Rollback/redo requests use the manifest's dedicated disk-authoritative
        // list path. Avoid updateWorldInfoList here: it downloads and parses the
        // user's complete settings payload and made event bursts extremely costly.
        await runtimeState.renderRouterUI();
        if (typeof runtimeState.refreshAgentManifest === 'function') {
            const source = (/** @type {CustomEvent} */ (event)).detail?.source || 'auto';
            await runtimeState.refreshAgentManifest(source);
        }
        updateUndoLabel();
        syncLastRunDisplay();
    });

    document.addEventListener('rt_generation_tick', () => {
        syncLastRunDisplay();
    });

    // Chat loads and server-owned passes change which history applies without
    // a browser-side lore pass, so they only ask the arrows to re-read it.
    document.addEventListener('rt_lore_history_changed', () => {
        syncAgentNav();
        syncLastRunDisplay();
    });

    // ── Lorebook Terminal Logic ──

    return { syncAgentNav, syncLastRunDisplay, updateUndoLabel };
}

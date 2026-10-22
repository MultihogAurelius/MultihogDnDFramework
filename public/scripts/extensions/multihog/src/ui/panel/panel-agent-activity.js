import { getChatViewSignal } from '../../../../../chat-state-client.js';
import { readAgentActivityState, readAgentKeysCollapsed, saveAgentKeysCollapsed } from '../../../../../multihog/agent-activity-state.js';
import { inspectLoreHistory, undoLoreHistory, redoLoreHistory } from '../../../../../multihog/lore-history-controller.js';
import { isLocationMappingEnabled } from '../../state/section-enabled.js';
import { lorebookAgentTurnsUntilDue, mapUpdaterMessagesUntilDue } from '../../features/generation/agent-cadence.js';

/** Wires Lorebook Agent history, active-key refresh, and last-run status controls. */
export function wireAgentActivity({
    agentPanel,
    inspectHistory = inspectLoreHistory,
    getChat,
    readActivity = readAgentActivityState,
    getViewSignal = getChatViewSignal,
    renderRouter,
    redoHistory = redoLoreHistory,
    refreshManifest,
    undoHistory = undoLoreHistory,
}) {
    const agentNavBack = /** @type {HTMLButtonElement|null} */ (agentPanel.querySelector('#rt-agent-nav-back'));
    const agentNavFwd = /** @type {HTMLButtonElement|null} */ (agentPanel.querySelector('#rt-agent-nav-fwd'));
    const agentNavLabel = /** @type {HTMLElement|null} */ (agentPanel.querySelector('#rt-agent-nav-label'));
    let history = [];
    let historyInspection = null;
    let historyBusy = false;

    const renderAgentNav = () => {
        const undoLen = history.filter(item => item.applied).length;
        const redoLen = history.filter(item => !item.applied).length;
        if (agentNavBack) agentNavBack.disabled = historyBusy || undoLen === 0;
        if (agentNavFwd) agentNavFwd.disabled = historyBusy || redoLen === 0;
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
        const signal = getViewSignal();
        history = [];
        historyInspection = null;
        void inspectHistory().then(result => {
            if (signal.aborted || request !== historyRequest) return;
            history = Array.isArray(result?.history) ? result.history : [];
            historyInspection = result;
            renderAgentNav();
        }).catch(error => {
            if (signal.aborted || request !== historyRequest) return;
            if (error.code !== 'CHAT_NOT_LOADED') console.warn('[RPG Tracker] Could not refresh lorebook history:', error);
            history = [];
            renderAgentNav();
        });
        renderAgentNav();
    };

    async function changeHistory(applied, mutate, source) {
        if (historyBusy || !history.some(item => item.applied === applied)) return;
        const signal = getViewSignal();
        if (signal.aborted) return;
        historyBusy = true; renderAgentNav();
        try {
            const result = await mutate(historyInspection);
            if (signal.aborted || result.detached) return;
            if (!result.changed) toastr.error('No Lorebook Agent pass was available for this operation.', 'Lorebook Agent');
            await refreshManifest(source);
        } catch (error) {
            console.error(`[Multihog] Lorebook ${source} failed:`, error);
            if (!signal.aborted) toastr.error(error.message || `Lorebook ${source} failed.`, 'Lorebook Agent');
        } finally {
            historyBusy = false;
            renderAgentNav();
            if (!signal.aborted) syncAgentNav();
        }
    }
    agentNavBack?.addEventListener('click', () => changeHistory(true, undoHistory, 'rollback'));
    agentNavFwd?.addEventListener('click', () => changeHistory(false, redoHistory, 'redo'));

    // updateUndoLabel kept as alias so existing call-sites still compile
    const updateUndoLabel = syncAgentNav;
    // ── Active Keys Refresh Button & Toggle ────────────────────────────────
    const keysToggleBtn = agentPanel.querySelector('#rt-agent-keys-toggle');
    if (keysToggleBtn) {
        keysToggleBtn.addEventListener('click', (e) => {
            if (e.target.closest('#rt-agent-keys-refresh')) {
                return;
            }
            const collapsed = !readAgentKeysCollapsed();
            saveAgentKeysCollapsed(collapsed);

            const keysContainer = agentPanel.querySelector('#rt-agent-router-active-keys');
            const chevron = agentPanel.querySelector('#rt-agent-keys-chevron');
            if (keysContainer) {
                keysContainer.style.display = collapsed ? 'none' : 'flex';
            }
            if (chevron) {
                chevron.style.transform = collapsed ? 'rotate(-90deg)' : '';
            }
        });
    }

    const keysRefreshBtn = agentPanel.querySelector('#rt-agent-keys-refresh');
    if (keysRefreshBtn) {
        keysRefreshBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (keysRefreshBtn.disabled) return;
            const signal = getViewSignal();
            keysRefreshBtn.disabled = true;
            keysRefreshBtn.querySelector('i')?.classList.add('fa-spin');
            try {
                await renderRouter();
                if (!signal.aborted) await refreshManifest('manual-button');
            } catch (error) {
                console.error('[Multihog] Lorebook refresh failed:', error);
                if (!signal.aborted) toastr.error('Lorebook refresh failed.', 'Lorebook Agent');
            } finally {
                keysRefreshBtn.disabled = false;
                keysRefreshBtn.querySelector('i')?.classList.remove('fa-spin');
            }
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
        const s = readActivity();
        if (!s) { lastRunEl.textContent = ''; return; }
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
        const signal = getViewSignal();
        try {
            await renderRouter();
            if (signal.aborted) return;
            const source = (/** @type {CustomEvent} */ (event)).detail?.source || 'auto';
            await refreshManifest(source);
        } catch (error) {
            console.error('[Multihog] Lorebook activity refresh failed:', error);
        }
        if (signal.aborted) return;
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

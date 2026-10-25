import { runtimeState } from '../../app/runtime-state.js';
import { flushStateSaves } from '../../state/sqlite-state-store.js';
import { createEvolutionPanelEditor, readEvolutionPanelState } from '../../../../../multihog/evolution-panel-state.js';
import { getChatIdentity, getChatViewSignal } from '../../../../../chat-state-client.js';
import { isUpdaterTaskRunning, isLorebookTaskRunning } from '../../../../../chat-submission-service.js';
import { isMapEvolutionRunning, runMapEvolutionPass } from '../../../map-evolution.js';
import { evolutionIntervalHoursForSettings, summarizeMapEvolutionSchedule } from '../../../map-evolution-lib.js';

const BADGE_ON = 'font-size:0.692em; padding:1px 7px; border-radius:10px; font-weight:bold; cursor:pointer; user-select:none; background:rgba(52,168,83,0.18); color:#34a853; border:1px solid rgba(52,168,83,0.3);';
const BADGE_OFF = 'font-size:0.692em; padding:1px 7px; border-radius:10px; font-weight:bold; cursor:pointer; user-select:none; background:rgba(255,255,255,0.06); color:rgba(255,255,255,0.35); border:1px solid rgba(255,255,255,0.1);';

function syncTickRows(agentPanel, scope) {
    const nRow = agentPanel.querySelector('#rt-agent-map-evo-n-row');
    const hint = agentPanel.querySelector('#rt-agent-map-evo-selected-hint');
    if (nRow) nRow.style.display = scope === 'active' ? 'none' : 'flex';
    if (hint) hint.style.display = scope === 'selected' ? 'block' : 'none';
}

/** Wires the Lorebook Agent's Map Evolution controls and status readout. */
export function wireAgentMapEvolution({
    agentPanel,
    extractCurrentTimeStr,
    formatInWorldTime,
    parseInWorldTime,
}) {
    const editors = new Map();
    const report = error => {
        console.error('[Multihog] Could not save Map Evolution:', error);
        toastr.error(error.message, 'Map Evolution change was not saved');
    };
    const editor = component => {
        if (!editors.get(component)?.isCurrent()) editors.set(component, createEvolutionPanelEditor(component, {
            onError: report,
            onSaved: () => {
                updateAgentMapEvolutionStatus();
                const s = readEvolutionPanelState();
                $('#rpg_map_evolution_enabled').prop('checked', s.mapEvolutionEnabled !== false);
                for (const [id, key] of [['interval_hours', 'mapEvolutionIntervalHours'], ['onsite_interval_hours', 'mapEvolutionOnSiteIntervalHours'],
                    ['onsite_interval_minutes', 'mapEvolutionOnSiteIntervalMinutes'], ['tick_scope', 'mapEvolutionTickScope'], ['tick_count', 'mapEvolutionTickCount']]) {
                    $(`#rpg_map_evolution_${id}`).val(s[key]);
                }
                $('#rpg_map_evolution_tick_randomize').prop('checked', s.mapEvolutionTickRandomize !== false);
                $('#rpg_map_evolution_n_row').toggle(s.mapEvolutionTickScope !== 'active');
                $('#rpg_map_evolution_interval_selected_hint').toggle(s.mapEvolutionTickScope === 'selected');
                runtimeState.updateMapEvolutionScheduleDisplayRef?.();
            },
        }));
        return editors.get(component);
    };
    const pending = key => [...editors.values()].some(owner => owner.isCurrent() && owner.hasPending(key));
    const stage = (component, key, value) => {
        try { editor(component).stage({ [key]: value }); }
        catch (error) { report(error); }
    };
    let drawerOpen = localStorage.getItem('rpg_tracker_agent_map_evo_open') === 'true';
    const paintDrawer = () => {
        const drawer = agentPanel.querySelector('#rt-agent-map-evo-drawer');
        if (drawer) drawer.style.display = drawerOpen ? 'block' : 'none';
        const icon = agentPanel.querySelector('#rt-agent-map-evo-toggle-icon');
        if (icon) icon.className = drawerOpen ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-right';
    };
    paintDrawer();
    const toggleAgentMapEvo = () => {
        drawerOpen = !drawerOpen;
        localStorage.setItem('rpg_tracker_agent_map_evo_open', String(drawerOpen));
        paintDrawer();
    };

    const mapHeader = agentPanel.querySelector('#rt-agent-map-evo-header');
    if (mapHeader) {
        mapHeader.addEventListener('click', (e) => {
            if (e.target instanceof Element && e.target.closest('#rt-agent-map-evo-enabled-badge')) return;
            toggleAgentMapEvo();
        });
    }

    const badgeEl = agentPanel.querySelector('#rt-agent-map-evo-enabled-badge');
    if (badgeEl) {
        badgeEl.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (badgeEl.disabled) return;
            badgeEl.disabled = true;
            try { await editor('global-config').save({ mapEvolutionEnabled: readEvolutionPanelState().mapEvolutionEnabled === false }); }
            catch { /* Captured editor reports failed acknowledgements. */ }
            finally { badgeEl.disabled = false; }
        });
    }

    function currentMemoMinutes(s) {
        const timeMatch = (s.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
        const timeStr = timeMatch ? extractCurrentTimeStr(timeMatch[1]) : '';
        return timeStr ? (parseInWorldTime(timeStr) ?? -1) : -1;
    }

    function updateAgentMapEvolutionStatus() {
        const s = readEvolutionPanelState();
        const schedule = summarizeMapEvolutionSchedule(s.mapEvolutionLastFiredBySite, {
            intervalHours: s.mapEvolutionIntervalHours,
            currentMinutes: currentMemoMinutes(s),
            intervalHoursFor: evolutionIntervalHoursForSettings(s, s.mapEvolutionLastSiteId || ''),
        });
        const lastEl = agentPanel.querySelector('#rt-agent-map-evo-last-fired');
        const nextEl = agentPanel.querySelector('#rt-agent-map-evo-next-fire');
        const badge = agentPanel.querySelector('#rt-agent-map-evo-enabled-badge');
        const reset = agentPanel.querySelector('#rt-agent-map-evo-reset-timeline');
        if (reset) reset.disabled = !s.available;
        if (lastEl) lastEl.textContent = schedule.lastMins >= 0 ? formatInWorldTime(schedule.lastMins) : 'Never';
        if (nextEl) nextEl.textContent = schedule.nextMins >= 0 ? formatInWorldTime(schedule.nextMins) : '—';
        if (badge) {
            const on = s.mapEvolutionEnabled !== false;
            badge.textContent = on ? 'ON' : 'OFF';
            badge.style.cssText = on ? BADGE_ON : BADGE_OFF;
        }

        const intervalInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-interval'));
        if (intervalInp && document.activeElement !== intervalInp && !pending('mapEvolutionIntervalHours')) {
            intervalInp.value = String(s.mapEvolutionIntervalHours ?? 8);
        }
        const onSiteInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-onsite-interval'));
        if (onSiteInp && document.activeElement !== onSiteInp && !pending('mapEvolutionOnSiteIntervalHours')) {
            onSiteInp.value = String(s.mapEvolutionOnSiteIntervalHours ?? 1);
        }
        const onSiteMinutesInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-onsite-minutes'));
        if (onSiteMinutesInp && document.activeElement !== onSiteMinutesInp && !pending('mapEvolutionOnSiteIntervalMinutes')) {
            onSiteMinutesInp.value = String(s.mapEvolutionOnSiteIntervalMinutes ?? 0);
        }
        const scopeSel = /** @type {HTMLSelectElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-tick-scope'));
        if (scopeSel && document.activeElement !== scopeSel && !pending('mapEvolutionTickScope')) {
            scopeSel.value = s.mapEvolutionTickScope || 'all';
        }
        const countInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-tick-count'));
        if (countInp && document.activeElement !== countInp && !pending('mapEvolutionTickCount')) {
            countInp.value = String(s.mapEvolutionTickCount ?? 2);
        }
        const randChk = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-map-evo-tick-randomize'));
        if (randChk && document.activeElement !== randChk && !pending('mapEvolutionTickRandomize')) {
            randChk.checked = s.mapEvolutionTickRandomize !== false;
        }
        syncTickRows(agentPanel, s.mapEvolutionTickScope || 'all');
    }
    runtimeState.updateAgentMapEvolutionStatusRef = updateAgentMapEvolutionStatus;

    const numericControls = [
        ['interval', 'mapEvolutionIntervalHours', 'global-config', 1, 168, 8],
        ['onsite-interval', 'mapEvolutionOnSiteIntervalHours', 'global-config', 0, 168, 1],
        ['onsite-minutes', 'mapEvolutionOnSiteIntervalMinutes', 'global-config', 0, 59, 0],
        ['tick-count', 'mapEvolutionTickCount', 'scheduler', 0, 50, 2],
    ];
    for (const [id, key, component, minimum, maximum, fallback] of numericControls) {
        const control = agentPanel.querySelector('#rt-agent-map-evo-' + id);
        if (!control) continue;
        const value = () => {
            const parsed = parseInt(control.value, 10);
            return Math.max(minimum, Math.min(maximum, Number.isFinite(parsed) ? parsed : fallback));
        };
        control.addEventListener('input', () => {
            if (control.value.trim() && Number.isFinite(parseInt(control.value, 10))) stage(component, key, value());
        });
        control.addEventListener('change', () => {
            const next = value(); control.value = String(next); stage(component, key, next);
        });
    }
    const scopeSel = agentPanel.querySelector('#rt-agent-map-evo-tick-scope');
    scopeSel?.addEventListener('change', () => stage('scheduler', 'mapEvolutionTickScope', scopeSel.value));
    const randChk = agentPanel.querySelector('#rt-agent-map-evo-tick-randomize');
    randChk?.addEventListener('change', () => stage('scheduler', 'mapEvolutionTickRandomize', Boolean(randChk.checked)));

    const fireNowBtn = agentPanel.querySelector('#rt-agent-map-evo-fire-now');
    if (fireNowBtn) {
        fireNowBtn.addEventListener('click', async () => {
            if (fireNowBtn.disabled) return;
            const identity = getChatIdentity(), fence = getChatViewSignal();
            const isCurrent = () => !fence.aborted && getChatIdentity().state === 'loaded' && getChatIdentity().chatId === identity.chatId;
            if (isLorebookTaskRunning() || isUpdaterTaskRunning() || isMapEvolutionRunning()) {
                toastr.warning('An agent is already running.', 'Map Evolution');
                return;
            }
            /** @type {HTMLButtonElement} */ (fireNowBtn).disabled = true;
            fireNowBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Evolving…';
            try {
                await flushStateSaves();
                if (!isCurrent()) return;
                const result = await runMapEvolutionPass({ trigger: 'manual', isManual: true });
                if (!isCurrent()) return;
                updateAgentMapEvolutionStatus();
                runtimeState.updateMapEvolutionScheduleDisplayRef?.();
                const skipped = result?.skipped;
                if (skipped === 'location_mapping_off' || skipped === 'dungeon_reality_off') {
                    toastr.warning('Persistent Maps is off.', 'Map Evolution');
                } else if (skipped === 'no_maps' || skipped === 'no_active_map' || skipped === 'no_matching_sites' || skipped === 'no_selection') {
                    toastr.warning('No mapped site to evolve.', 'Map Evolution');
                } else if (skipped === 'disabled') {
                    toastr.warning('Map Evolution is disabled.', 'Map Evolution');
                } else if (skipped === 'busy') {
                    toastr.warning('An agent is already running.', 'Map Evolution');
                } else if (skipped === 'stopped') {
                    toastr['info']('Stopped.', 'Map Evolution');
                } else if (result?.baseline) {
                    toastr['info']('Interval baseline stamped. Evolution will fire after the interval elapses.', 'Map Evolution');
                } else if (result?.ok && result?.applied === 0) {
                    toastr['info']('Nothing durable changed.', 'Map Evolution');
                } else if (result?.ok) {
                    toastr['success']('Map Evolution applied.', 'Map Evolution');
                } else {
                    toastr.error(result?.error || 'Could not apply a valid evolution update.', 'Map Evolution');
                }
            } catch (e) {
                if (isCurrent()) toastr.error(`Map Evolution error: ${e.message}`, 'Map Evolution');
            } finally {
                /** @type {HTMLButtonElement} */ (fireNowBtn).disabled = false;
                fireNowBtn.innerHTML = '<i class="fa-solid fa-map-location-dot"></i> Evolve Now';
            }
        });
    }

    const resetBtn = agentPanel.querySelector('#rt-agent-map-evo-reset-timeline');
    if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
            if (resetBtn.disabled) return;
            resetBtn.disabled = true;
            try {
                const target = editor('scheduler');
                await target.save({ mapEvolutionLastFiredBySite: {} });
                if (target.isCurrent()) toastr.info('Map Evolution timeline reset. Next interval starts from the current time.', 'Map Evolution');
            } catch { /* The captured editor reports failed acknowledgements. */ }
            finally { resetBtn.disabled = false; }
        });
    }

    const testingGroundBtn = agentPanel.querySelector('#rt-agent-map-evo-testing-ground');
    if (testingGroundBtn) {
        testingGroundBtn.addEventListener('click', async () => {
            const { openMapEvolutionTestingGround } = await import('./panel-map-evolution-debug.js');
            await openMapEvolutionTestingGround();
        });
    }

    return { updateStatus: updateAgentMapEvolutionStatus };
}

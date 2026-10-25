import { renderWorldScheduleStatus, setScheduleControlBusy } from '../../../../../multihog/schedule-status.js';
import { createWorldPanelEditor, readWorldPanelState } from '../../../../../multihog/world-panel-state.js';
import { captureWorldTask } from '../../../../../multihog/world-actions.js';

/** Wires the Lorebook Agent's World Progression controls and status readout. */
export function wireAgentWorldProgression({
    agentPanel,
    confirmAndPurgeWorldHistory,
}) {
        const editors = new Map();
        const report = error => {
            console.error('[Multihog] Could not save World Progression:', error);
            toastr.error(error.message, 'World Progression change was not saved');
        };
        const editor = component => {
            if (!editors.get(component)?.isCurrent()) editors.set(component, createWorldPanelEditor(component, {
                onError: report,
                onSaved: () => {
                    updateAgentWorldStatus();
                    const s = readWorldPanelState();
                    $('#rpg_world_progression_enabled').prop('checked', s.worldProgressionEnabled);
                    $('#rpg_world_progression_interval').val(s.worldProgressionIntervalHours);
                    $('#rpg_world_progression_locations_per_report').val(s.worldProgressionLocationsPerReport);
                    renderWorldScheduleStatus();
                },
            }));
            return editors.get(component);
        };
        let worldOpen = localStorage.getItem('rpg_tracker_agent_world_open') === 'true';
        const paintWorldOpen = () => {
            const drawer = agentPanel.querySelector('#rt-agent-world-drawer');
            if (drawer) drawer.style.display = worldOpen ? 'block' : 'none';
            const icon = agentPanel.querySelector('#rt-agent-world-toggle-icon');
            if (icon) icon.className = worldOpen ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-right';
        };
        paintWorldOpen();
        const toggleAgentWorld = () => {
            worldOpen = !worldOpen;
            localStorage.setItem('rpg_tracker_agent_world_open', String(worldOpen));
            paintWorldOpen();
        };
        const worldHeader = agentPanel.querySelector('#rt-agent-world-header');
        if (worldHeader) {
            worldHeader.addEventListener('click', (e) => {
                if (e.target instanceof Element && e.target.closest('#rt-agent-world-enabled-badge')) return;
                toggleAgentWorld();
            });
        }

        const badgeEl = agentPanel.querySelector('#rt-agent-world-enabled-badge');
        if (badgeEl) {
            badgeEl.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (badgeEl.disabled) return;
                badgeEl.disabled = true;
                try { await editor('global-config').save({ worldProgressionEnabled: !readWorldPanelState().worldProgressionEnabled }); }
                catch { /* The captured editor reports its failed acknowledgement. */ }
                finally { badgeEl.disabled = false; }
            });
        }

        // ── Agent World Progression status display helper ──
        function updateAgentWorldStatus() {
            renderWorldScheduleStatus(agentPanel, { state: readWorldPanelState() });
        }

        // ── Agent World Interval input ──
        const worldIntervalInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-world-interval'));
        if (worldIntervalInp) {
            worldIntervalInp.addEventListener('input', () => {
                try { editor('global-config').stage({ worldProgressionIntervalHours: Math.max(1, parseInt(worldIntervalInp.value, 10) || 24) }); }
                catch (error) { report(error); }
            });
        }

        // ── Agent World Locations per report ──
        const worldLocationsInp = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector('#rt-agent-world-locations'));
        if (worldLocationsInp) {
            worldLocationsInp.addEventListener('change', () => {
                const value = Math.max(1, Math.min(12, parseInt(worldLocationsInp.value, 10) || 3));
                worldLocationsInp.value = String(value);
                try { editor('campaign-config').stage({ worldProgressionLocationsPerReport: value }); }
                catch (error) { report(error); }
            });
        }

        // ── Agent World Fire Now button ──
        const worldFireNowBtn = agentPanel.querySelector('#rt-agent-world-fire-now');
        if (worldFireNowBtn) {
            worldFireNowBtn.addEventListener('click', async () => {
                const task = captureWorldTask();
                /** @type {HTMLButtonElement} */ (worldFireNowBtn).disabled = true;
                worldFireNowBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Generating…';
                try {
                    const result = await task.run();
                    if (!result.success) return;
                    updateAgentWorldStatus();
                    toastr['success']('World Progression report generated.', 'World Progression');
                } catch (e) {
                    toastr['error'](`World Progression error: ${e.message}`, 'World Progression');
                } finally {
                    /** @type {HTMLButtonElement} */ (worldFireNowBtn).disabled = false;
                    worldFireNowBtn.innerHTML = '<i class="fa-solid fa-globe"></i> Fire Now';
                }
            });
        }

        // ── Agent World Fire with Extra Instructions button ──
        const worldFireExtraBtn = agentPanel.querySelector('#rt-agent-world-fire-extra');
        if (worldFireExtraBtn) {
            worldFireExtraBtn.addEventListener('click', async () => {
                const task = captureWorldTask();

                const popupBody = `
                    <div style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box;">
                        <div style="font-size:13px; opacity:0.9; font-weight:bold;">🌍 Fire with Extra Instructions</div>
                        <div style="font-size:11px; opacity:0.7; line-height:1.4;">
                            Enter extra instructions to append to the World Progression system prompt for this run only (e.g., "make things pick up", "get more chaotic").
                        </div>
                        <textarea id="rt_wp_extra_instructions_agent" rows="4" class="text_pole"
                            style="font-size:12px; resize:vertical; width:100%;"
                            placeholder="e.g. Make the factions more aggressive, increase conflicts, or introduce a major weather event."></textarea>
                    </div>
                `;

                let extraInstructions = '';
                setTimeout(() => {
                    const textarea = document.getElementById('rt_wp_extra_instructions_agent');
                    if (textarea) {
                        textarea.addEventListener('input', () => { extraInstructions = textarea.value.trim(); });
                    }
                }, 100);

                const { Popup } = SillyTavern.getContext();
                const choice = await Popup.show.confirm('World Progression', popupBody, { okButton: 'Fire', cancelButton: 'Cancel' });
                if (!choice || !task.isCurrent()) return;
                /** @type {HTMLButtonElement} */ (worldFireExtraBtn).disabled = true;
                worldFireExtraBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Generating…';
                try {
                    const result = await task.run({ instruction: extraInstructions });
                    if (!result.success) return;
                    updateAgentWorldStatus();
                    toastr['success']('World Progression report generated.', 'World Progression');
                } catch (e) {
                    toastr['error'](`World Progression error: ${e.message}`, 'World Progression');
                } finally {
                    /** @type {HTMLButtonElement} */ (worldFireExtraBtn).disabled = false;
                    worldFireExtraBtn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Fire with Extra Instructions';
                }
            });
        }

        // ── Agent World Reset Timeline button ──
        const worldResetBtn = agentPanel.querySelector('#rt-agent-world-reset-timeline');
        if (worldResetBtn) {
            worldResetBtn.addEventListener('click', async () => {
                if (worldResetBtn.disabled) return;
                setScheduleControlBusy(worldResetBtn, true);
                try {
                    const target = editor('scheduler');
                    await target.save({ worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '' });
                    if (!target.isCurrent()) return;
                    toastr.info('World Progression timeline reset. Next report will start from the current time.', 'World Progression');
                } catch { /* No success notification after a failed reset. */ }
                finally { setScheduleControlBusy(worldResetBtn, false); }
            });
        }

        const worldPurgeBtn = agentPanel.querySelector('#rt-agent-world-purge-history');
        if (worldPurgeBtn) {
            worldPurgeBtn.addEventListener('click', () => { void confirmAndPurgeWorldHistory(); });
        }

        // ── Agent World Progression Toggle ──

    return { updateStatus: updateAgentWorldStatus };
}

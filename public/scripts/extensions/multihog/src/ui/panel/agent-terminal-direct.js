/** Wire per-tab Terminal/Direct Prompt send bars in the Lorebook Agent panel. */

import { AGENT_TERMINAL_TAB_IDS } from './agent-terminal.js';
import { saveDirectPromptDraft, saveSettingsFields } from '../../state/sqlite-state-store.js';
import { captureLorebookTask } from '../../../../../multihog/lorebook-actions.js';
import { captureUpdaterTask } from '../../../../../multihog/updater-actions.js';
import { captureArchitectTask } from '../../../../../multihog/architect-actions.js';

const DRAFT_KEYS = {
    state_tracker: 'stateTrackerDirectPrompt',
    lorebook_agent: 'routerDirectPrompt',
    map_updater: 'mapUpdaterDirectPrompt',
    map_evolution: 'mapEvolutionDirectPrompt',
    map_architect: 'mapArchitectDirectPrompt',
};

const LOOKBACK_KEYS = {
    state_tracker: 'directPromptContext',
    lorebook_agent: 'routerDirectLookback',
    map_updater: 'mapUpdaterDirectLookback',
    map_evolution: 'mapEvolutionDirectLookback',
    map_architect: 'mapArchitectDirectLookback',
};

function parseLookback(raw, fallback = 10) {
    const n = parseInt(String(raw ?? ''), 10);
    return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

/** Extract an explicit Map Architect creation target from a natural direct command. */
export function parseMapArchitectCreateDirective(value) {
    const text = String(value || '').trim();
    const match = text.match(/\bcreate\s+(?:an?\s+)?(SETTLEMENT|DUNGEON|INTERIOR)\s+map\s+for\s+(?:"([^"]+)"|'([^']+)'|([^:\r\n]+?))\s*(?::|$)/i);
    if (!match) return null;
    const site = String(match[2] || match[3] || match[4] || '').trim();
    if (!site) return null;
    return { kind: match[1].toUpperCase(), site };
}

/**
 * @param {object} options
 * @param {HTMLElement} options.agentPanel
 * @param {() => object} options.getSettings
 * @param {() => boolean} options.agentsBusy
 * @param {(msg: string, options?: object) => Promise<any>} options.sendDirectPrompt
 * @param {(opts: object) => Promise<any>} options.runMapEvolutionPass
 * @param {() => Promise<Array<{siteRoot: string, kind: string, current?: boolean}>>} options.listMappedEvolutionSites
 * @param {(sites: any[], escapeHtml: Function) => Promise<string[]|null>} options.promptMappedEvolutionSites
 * @param {(s: string) => string} options.escapeHtml
 * @param {(running?: boolean) => void} [options.updateAgentStatusIndicator]
 * @param {() => boolean} [options.isRouterRunning]
 */
export function wireAgentTerminalDirectPrompts({
    agentPanel,
    getSettings,
    agentsBusy,
    sendDirectPrompt,
    runMapEvolutionPass,
    listMappedEvolutionSites,
    promptMappedEvolutionSites,
    escapeHtml,
    updateAgentStatusIndicator,
    isRouterRunning,
}) {
    if (!agentPanel) return;

    const persistDraft = (tabId, value, delay = 600) => {
        const key = DRAFT_KEYS[tabId];
        if (!key) return Promise.resolve();
        const s = getSettings();
        s[key] = value;
        return saveDirectPromptDraft(key, value, delay);
    };

    const persistLookback = (tabId, value) => {
        const key = LOOKBACK_KEYS[tabId];
        if (!key) return;
        const s = getSettings();
        s[key] = value;
        void saveSettingsFields([key]).catch(error => {
            console.error(`[Multihog] Could not save direct-prompt lookback ${key}:`, error);
        });
    };

    const readLookback = (tabId) => {
        const input = agentPanel.querySelector(`#rt-terminal-direct-lookback-${tabId}`);
        const s = getSettings();
        const fallback = Number(s[LOOKBACK_KEYS[tabId]]) || 10;
        return input ? parseLookback(input.value, fallback) : fallback;
    };

    const clearDraft = async (tabId) => {
        const input = /** @type {HTMLTextAreaElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-${tabId}`));
        const key = DRAFT_KEYS[tabId];
        const previous = input?.value ?? getSettings()[key];
        try {
            await persistDraft(tabId, '', 0);
        } catch (error) {
            getSettings()[key] = previous;
            throw error;
        }
        if (input) input.value = '';
    };

    const summarizeMapUpdater = (result) => {
        const skipped = result?.skipped;
        if (skipped === 'location_mapping_off' || skipped === 'dungeon_reality_off') {
            return { kind: 'warning', message: 'Persistent Maps is off.' };
        }
        if (skipped === 'no_active_map') return { kind: 'warning', message: 'No active dungeon or settlement map.' };
        if (skipped === 'no_such_map') return { kind: 'warning', message: 'That mapped site could not be loaded.' };
        if (skipped === 'disabled') return { kind: 'warning', message: 'Map Updater is disabled.' };
        if (skipped === 'busy') return { kind: 'warning', message: 'Another agent is already running.' };
        if (skipped === 'stopped') return { kind: 'info', message: 'Stopped.' };
        if (result?.ok && result?.noop) return { kind: 'info', message: 'Nothing durable changed.' };
        if (result?.ok) return { kind: 'success', message: 'Occupancy update applied.' };
        return { kind: 'error', message: 'Could not apply a valid occupancy update.' };
    };

    const summarizeMapEvolution = (result) => {
        const skipped = result?.skipped;
        if (skipped === 'location_mapping_off') return { kind: 'warning', message: 'Persistent Maps is off.' };
        if (skipped === 'no_maps' || skipped === 'no_matching_sites') return { kind: 'warning', message: 'No mapped site to evolve.' };
        if (skipped === 'disabled') return { kind: 'warning', message: 'Map Evolution is disabled.' };
        if (skipped === 'busy') return { kind: 'warning', message: 'Another agent is already running.' };
        if (result?.ok && result?.baseline) return { kind: 'info', message: 'Baseline stamps only — nothing to evolve yet.' };
        if (result?.ok) return { kind: 'success', message: 'Map Evolution pass complete.' };
        return { kind: 'error', message: 'Map Evolution could not complete.' };
    };

    const resolveCurrentSiteRoot = async () => {
        const sites = typeof listMappedEvolutionSites === 'function'
            ? await listMappedEvolutionSites().catch(() => [])
            : [];
        const current = sites.find(site => site.current);
        if (current?.siteRoot) return current.siteRoot;
        if (sites.length === 1) return sites[0].siteRoot;
        return '';
    };

    const runForTab = async (tabId) => {
        const input = /** @type {HTMLTextAreaElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-${tabId}`));
        if (!input) return;
        const msg = String(input.value || '').trim();
        if (!msg) return;

        const lookback = readLookback(tabId);
        const lorebookTask = tabId === 'lorebook_agent' ? captureLorebookTask() : null;
        const updaterTask = tabId === 'map_updater' ? captureUpdaterTask() : null;
        const architectTask = tabId === 'map_architect' ? captureArchitectTask() : null;
        const lookbackInput = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-lookback-${tabId}`));
        if (lookbackInput) {
            lookbackInput.value = String(lookback);
            persistLookback(tabId, lookback);
        }

        if (tabId !== 'state_tracker' && typeof agentsBusy === 'function' && agentsBusy()) {
            toastr.warning('An agent is already running.', 'Terminal/Direct Prompt');
            return;
        }

        try {
            await clearDraft(tabId);
        } catch (error) {
            if (architectTask && !architectTask.isCurrent()) return;
            console.error('[Multihog] Could not clear direct-prompt draft:', error);
            toastr.error('The direct-prompt draft was not saved. Reload before sending again.', 'Terminal/Direct Prompt');
            return;
        }

        if (tabId === 'state_tracker') {
            toastr['info']('Running State Tracker with specific command...');
            await sendDirectPrompt(msg);
            return;
        }

        if (tabId === 'lorebook_agent') {
            if (!lorebookTask.isCurrent()) return;
            toastr['info']('Running Lorebook Agent with specific command...');
            await lorebookTask.run({ mode: 'direct', instruction: msg, lookback });
            return;
        }

        if (tabId === 'map_updater') {
            if (!updaterTask.isCurrent()) return;
            toastr['info']('Running Map Updater with specific command...');
            if (typeof updateAgentStatusIndicator === 'function' && typeof isRouterRunning === 'function') {
                updateAgentStatusIndicator(isRouterRunning());
            }
            const result = await updaterTask.run({ lookback: Math.min(100, lookback), instruction: msg });
            if (!updaterTask.isCurrent() || result.detached) return;
            if (typeof updateAgentStatusIndicator === 'function' && typeof isRouterRunning === 'function') {
                updateAgentStatusIndicator(isRouterRunning());
            }
            const summary = summarizeMapUpdater(result);
            toastr[summary.kind === 'success' ? 'success' : summary.kind === 'warning' ? 'warning' : summary.kind === 'error' ? 'error' : 'info'](
                summary.message,
                'Map Updater',
            );
            return;
        }

        if (tabId === 'map_evolution') {
            const sites = typeof listMappedEvolutionSites === 'function'
                ? await listMappedEvolutionSites()
                : [];
            if (!sites.length) {
                toastr.warning('No mapped site to evolve.', 'Map Evolution');
                return;
            }
            let siteRoots = sites.filter(site => site.current).map(site => site.entryId);
            if (!siteRoots.length) {
                siteRoots = await promptMappedEvolutionSites(sites, escapeHtml);
                if (!siteRoots) return;
                if (!siteRoots.length) {
                    toastr.warning('Check at least one mapped site.', 'Map Evolution');
                    return;
                }
            }
            toastr['info']('Running Map Evolution with specific command...');
            if (typeof updateAgentStatusIndicator === 'function' && typeof isRouterRunning === 'function') {
                updateAgentStatusIndicator(isRouterRunning());
            }
            const result = await runMapEvolutionPass({
                trigger: 'manual',
                isManual: true,
                siteIds: siteRoots,
                directInstruction: msg,
                lookback,
            });
            if (typeof updateAgentStatusIndicator === 'function' && typeof isRouterRunning === 'function') {
                updateAgentStatusIndicator(isRouterRunning());
            }
            const summary = summarizeMapEvolution(result);
            toastr[summary.kind === 'success' ? 'success' : summary.kind === 'warning' ? 'warning' : summary.kind === 'error' ? 'error' : 'info'](
                summary.message,
                'Map Evolution',
            );
            return;
        }

        if (tabId === 'map_architect') {
            if (!architectTask.isCurrent()) return;
            const directive = parseMapArchitectCreateDirective(msg);
            const activeSiteRoot = await resolveCurrentSiteRoot();
            if (!architectTask.isCurrent()) return;
            const siteRoot = directive?.site || activeSiteRoot;
            if (!siteRoot) {
                toastr.warning('Name a site with “Create INTERIOR/DUNGEON/SETTLEMENT map for \"Site Name\"”, or open a mapped location first.', 'Map Architect');
                return;
            }
            toastr['info'](`Running Map Architect for ${siteRoot}...`);
            const result = await architectTask.run({ mode: 'infer', site: siteRoot,
                instruction: msg, lookback: Math.min(100, lookback), ...(directive ? { kind: directive.kind } : {}) });
            if (!architectTask.isCurrent() || result.detached) return;
            if (result.success) {
                toastr['success'](`Map Architect finished for ${siteRoot}.`, 'Map Architect');
            } else if (result.status !== 'failed') {
                toastr.error(result.message || 'Map Architect did not commit a map.', 'Map Architect');
            }
        }
    };

    AGENT_TERMINAL_TAB_IDS.forEach(tabId => {
        const input = agentPanel.querySelector(`#rt-terminal-direct-${tabId}`);
        const lookbackInput = agentPanel.querySelector(`#rt-terminal-direct-lookback-${tabId}`);
        const runBtn = agentPanel.querySelector(`.rt-agent-terminal-direct-run[data-terminal-tab="${tabId}"]`);

        if (input) {
            const grow = () => {
                const line = parseFloat(getComputedStyle(input).lineHeight) || 16;
                const max = line * 5;
                input.style.height = 'auto';
                input.style.overflowY = 'hidden';
                const next = Math.min(max, Math.max(line, input.scrollHeight));
                input.style.height = `${next}px`;
                input.style.overflowY = input.scrollHeight > max + 1 ? 'auto' : 'hidden';
            };
            grow();
            input.addEventListener('input', () => {
                grow();
                persistDraft(tabId, /** @type {HTMLTextAreaElement} */ (input).value);
            });
            input.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void runForTab(tabId);
                }
            });
        }
        if (lookbackInput) {
            lookbackInput.addEventListener('change', () => {
                const value = parseLookback(/** @type {HTMLInputElement} */ (lookbackInput).value, 10);
                /** @type {HTMLInputElement} */ (lookbackInput).value = String(value);
                persistLookback(tabId, value);
            });
        }
        if (runBtn) {
            runBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                void runForTab(tabId);
            });
        }
    });
}

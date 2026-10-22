/** Wire per-tab Terminal/Direct Prompt send bars in the Lorebook Agent panel. */

import { AGENT_TERMINAL_TAB_IDS } from './agent-terminal.js';
import { saveDirectPromptDraft, readStateComponent, commitCampaignValues, commitGlobalValues } from '../../state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../../../../chat-state-client.js';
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

    const pendingLookbacks = new Map();
    const runningTabs = new Set();
    const captureView = () => {
        const chatId = getChatIdentity().chatId, viewSignal = getChatViewSignal();
        const isCurrent = () => !viewSignal.aborted && getChatIdentity().chatId === chatId;
        readStateComponent('campaign-config', { chatId, fields: [] });
        return { chatId, viewSignal, isCurrent };
    };
    const lookbackComponent = tabId => tabId === 'state_tracker' ? 'global-config' : 'campaign-config';
    const reportError = error => {
        if (error.detached) return;
        console.error('[Multihog] Terminal action failed:', error);
        toastr.error(error.message || 'Terminal action failed. Reload before retrying.', 'Terminal/Direct Prompt');
    };

    const persistDraft = (tabId, value, delay = 600, view = captureView()) => {
        const key = DRAFT_KEYS[tabId];
        if (!key) return Promise.resolve();
        return saveDirectPromptDraft(key, value, delay, view);
    };

    const persistLookback = async (tabId, value) => {
        const key = LOOKBACK_KEYS[tabId];
        if (!key) return;
        const view = captureView();
        const component = lookbackComponent(tabId);
        const current = readStateComponent(component, { chatId: view.chatId, fields: [key] });
        if (current.value[key] === value) return;
        const write = component === 'global-config' ? commitGlobalValues : commitCampaignValues;
        try { await write({ [key]: value }, { expectedRevision: current.revision, chatId: view.chatId }); }
        catch (error) { if (!view.isCurrent()) error.detached = true; throw error; }
    };

    const readLookback = (tabId) => {
        const input = agentPanel.querySelector(`#rt-terminal-direct-lookback-${tabId}`);
        const current = readStateComponent(lookbackComponent(tabId), { fields: [LOOKBACK_KEYS[tabId]] });
        const fallback = parseLookback(current.value[LOOKBACK_KEYS[tabId]], 10);
        return input ? parseLookback(input.value, fallback) : fallback;
    };

    const clearDraft = async (tabId, submitted, view) => {
        const input = /** @type {HTMLTextAreaElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-${tabId}`));
        if (input?.value !== submitted) return;
        await persistDraft(tabId, '', 0, view);
        if (view.isCurrent() && input?.value === submitted) input.value = '';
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

    const performForTab = async (tabId) => {
        const input = /** @type {HTMLTextAreaElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-${tabId}`));
        if (!input) return;
        const submitted = input.value;
        const msg = String(input.value || '').trim();
        if (!msg) return;

        const view = captureView();
        const pendingLookback = pendingLookbacks.get(tabId);
        if (pendingLookback?.signal === view.viewSignal) await pendingLookback.promise;
        if (!view.isCurrent()) return;

        const lookback = readLookback(tabId);
        const lookbackInput = /** @type {HTMLInputElement|null} */ (agentPanel.querySelector(`#rt-terminal-direct-lookback-${tabId}`));
        if (lookbackInput) {
            lookbackInput.value = String(lookback);
            await persistLookback(tabId, lookback);
        }
        if (!view.isCurrent()) return;

        if (tabId !== 'state_tracker' && typeof agentsBusy === 'function' && agentsBusy()) {
            toastr.warning('An agent is already running.', 'Terminal/Direct Prompt');
            return;
        }

        try {
            await clearDraft(tabId, submitted, view);
        } catch (error) {
            if (!view.isCurrent()) return;
            console.error('[Multihog] Could not clear direct-prompt draft:', error);
            toastr.error('The direct-prompt draft was not saved. Reload before sending again.', 'Terminal/Direct Prompt');
            return;
        }
        if (!view.isCurrent()) return;
        const lorebookTask = tabId === 'lorebook_agent' ? captureLorebookTask() : null;
        const updaterTask = tabId === 'map_updater' ? captureUpdaterTask() : null;
        const architectTask = tabId === 'map_architect' ? captureArchitectTask() : null;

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
            if (!view.isCurrent() || !updaterTask.isCurrent() || result?.detached) return;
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
            if (!view.isCurrent()) return;
            if (!sites.length) {
                toastr.warning('No mapped site to evolve.', 'Map Evolution');
                return;
            }
            let siteRoots = sites.filter(site => site.current).map(site => site.entryId);
            if (!siteRoots.length) {
                siteRoots = await promptMappedEvolutionSites(sites, escapeHtml);
                if (!view.isCurrent()) return;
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
            if (!view.isCurrent() || result?.detached) return;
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

    const runForTab = async tabId => {
        if (runningTabs.has(tabId)) return;
        runningTabs.add(tabId);
        const signal = getChatViewSignal();
        try { await performForTab(tabId); }
        catch (error) { if (signal.aborted) error.detached = true; reportError(error); }
        finally { runningTabs.delete(tabId); }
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
                try { void persistDraft(tabId, /** @type {HTMLTextAreaElement} */ (input).value).catch(reportError); }
                catch (error) { reportError(error); }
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
                const pending = persistLookback(tabId, value);
                pendingLookbacks.set(tabId, { promise: pending, signal: getChatViewSignal() });
                void pending.catch(reportError);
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

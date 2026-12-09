import { createServerRunSync } from '../extensions/multihog/src/features/generation/server-run-sync.js';
import { getActiveDatabaseCampaignId } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { broadcastAgentStep, broadcastStateTrackerStep } from '../extensions/multihog/src/ui/panel/agent-terminal.js';
import { isLorebookTaskRunning, isUpdaterTaskRunning } from '../chat-submission-service.js';
import { isMapEvolutionRunning } from '../extensions/multihog/map-evolution.js';
import { setTrackerBusy } from './runtime-status.js';

// Presentation only; server jobs and committed components remain authoritative.
let serverAgentBusy = false;
let serverWorkingTabs = new Set();

export function updateAgentStatusIndicator(running = isLorebookTaskRunning(), root = globalThis.document) {
    const stop = root?.getElementById?.('rt-agent-stop-btn');
    const play = root?.getElementById?.('rt-agent-router-manual-run');
    const canStop = isLorebookTaskRunning() || isUpdaterTaskRunning() || isMapEvolutionRunning() || serverAgentBusy;
    const busy = running || canStop || serverAgentBusy;
    if (stop) stop.style.display = canStop ? 'flex' : 'none';
    if (play) play.style.opacity = busy ? '0.3' : '';
    const workingTabs = new Set(serverWorkingTabs);
    if (isLorebookTaskRunning()) workingTabs.add('lorebook_agent');
    if (isUpdaterTaskRunning()) workingTabs.add('map_updater');
    if (isMapEvolutionRunning()) workingTabs.add('map_evolution');
    const terminalTabs = root?.getElementById?.('rt-agent-terminal-tabs');
    if (terminalTabs?.querySelectorAll) {
        for (const btn of terminalTabs.querySelectorAll('.rt-agent-terminal-tab-btn')) {
            btn.classList.toggle('rt-agent-terminal-tab-working', workingTabs.has(btn.getAttribute('data-terminal-tab')));
        }
    }
}

const applyProgress = createServerRunSync({
    getActiveChatId: getActiveDatabaseCampaignId,
    onTrackerProgress: broadcastStateTrackerStep,
    onAgentProgress: broadcastAgentStep,
    setTrackerBusy,
    setAgentBusy(busy) {
        serverAgentBusy = busy;
        updateAgentStatusIndicator();
    },
    setWorkingTabs(tabs) {
        serverWorkingTabs = new Set(tabs);
        updateAgentStatusIndicator();
    },
});

export function syncServerGenerationProgress(run) { applyProgress(run); }
export function resetServerGenerationProgress() {
    applyProgress.reset();
    globalThis.document?.dispatchEvent?.(new Event('rt_agent_terminal_reset'));
}

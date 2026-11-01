import { createServerRunSync } from '../extensions/multihog/src/features/generation/server-run-sync.js';
import { getActiveDatabaseCampaignId } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { broadcastStateTrackerStep } from '../extensions/multihog/src/ui/panel/agent-terminal.js';
import { isLorebookTaskRunning, isUpdaterTaskRunning } from '../chat-submission-service.js';
import { isMapEvolutionRunning } from '../extensions/multihog/map-evolution.js';
import { setTrackerBusy } from './runtime-status.js';

// Presentation only; server jobs and committed components remain authoritative.
let serverAgentBusy = false;

export function updateAgentStatusIndicator(running = isLorebookTaskRunning(), root = globalThis.document) {
    const stop = root?.getElementById('rt-agent-stop-btn');
    const play = root?.getElementById('rt-agent-router-manual-run');
    const busy = Boolean(running || isUpdaterTaskRunning() || isMapEvolutionRunning() || serverAgentBusy);
    if (stop) stop.style.display = busy ? 'flex' : 'none';
    if (play) play.style.opacity = busy ? '0.3' : '';
}

const applyProgress = createServerRunSync({
    getActiveChatId: getActiveDatabaseCampaignId,
    onTrackerProgress: broadcastStateTrackerStep,
    setTrackerBusy,
    setAgentBusy(busy) {
        serverAgentBusy = busy;
        updateAgentStatusIndicator();
    },
});

export function syncServerGenerationProgress(run) { applyProgress(run); }
export function resetServerGenerationProgress() { applyProgress.reset(); }

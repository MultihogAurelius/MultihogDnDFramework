const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'waiting_retry', 'awaiting_client_tool']);
const FOREGROUND_JOB_KINDS = new Set(['pre-prompt-context', 'prompt-snapshot', 'narrator']);
const TRACKER_JOB_KINDS = new Set(['state-tracker']);
const AGENT_JOB_KINDS = new Set([
    'lorebook-agent', 'map-updater', 'map-evolution', 'world-progression', 'world-progression-recheck',
]);

function hasActiveJob(jobs, kinds) {
    return jobs.some(job => kinds.has(job?.kind) && ACTIVE_JOB_STATUSES.has(job?.status));
}

/**
 * Mirrors a server-owned turn into the panels. Busy indicators follow the
 * post-turn job statuses, and campaign state is re-read after every job that
 * can commit it, so the tracker updates without a page reload. Panels are
 * notified after each refresh even when nothing changed, because countdowns
 * derived from the chat still advance.
 */
export function createServerRunSync({
    getActiveChatId,
    refreshCampaign,
    onCampaignRefreshed,
    setTrackerBusy,
    setAgentBusy,
    onRefreshError = () => {},
}) {
    const succeededByRun = new Map();
    const finishedRuns = new Set();
    let trackerBusy = false;
    let agentBusy = false;
    let refreshChain = Promise.resolve();
    let refreshQueued = false;

    const setBusy = (tracker, agent) => {
        if (tracker !== trackerBusy) {
            trackerBusy = tracker;
            setTrackerBusy(tracker);
        }
        if (agent !== agentBusy) {
            agentBusy = agent;
            setAgentBusy(agent);
        }
    };

    const requestRefresh = (chatId) => {
        if (refreshQueued) return refreshChain;
        refreshQueued = true;
        refreshChain = refreshChain.then(async () => {
            refreshQueued = false;
            if (chatId !== String(getActiveChatId() || '')) return;
            const result = await refreshCampaign(chatId);
            if (chatId === String(getActiveChatId() || '')) {
                await onCampaignRefreshed(result || { refreshed: false, components: [], loreScopeChanged: false });
            }
        }).catch(onRefreshError);
        return refreshChain;
    };

    return function applyServerRunSnapshot(run) {
        const runId = String(run?.id || '');
        const chatId = String(run?.chatId || '');
        if (!runId || !chatId) return undefined;
        if (chatId !== String(getActiveChatId() || '')) {
            succeededByRun.delete(runId);
            setBusy(false, false);
            return undefined;
        }
        if (finishedRuns.has(runId)) return undefined;
        const jobs = Array.isArray(run.jobs) ? run.jobs : [];
        const terminal = TERMINAL_RUN_STATUSES.has(String(run.status || ''));
        setBusy(!terminal && hasActiveJob(jobs, TRACKER_JOB_KINDS), !terminal && hasActiveJob(jobs, AGENT_JOB_KINDS));

        const succeeded = succeededByRun.get(runId) || new Set();
        let committed = false;
        for (const job of jobs) {
            if (FOREGROUND_JOB_KINDS.has(job?.kind) || job?.status !== 'succeeded' || succeeded.has(job.id)) continue;
            succeeded.add(job.id);
            committed = true;
        }
        succeededByRun.delete(runId);
        if (terminal) finishedRuns.add(runId);
        else succeededByRun.set(runId, succeeded);
        return committed || terminal ? requestRefresh(chatId) : undefined;
    };
}

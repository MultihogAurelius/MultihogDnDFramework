import { describeGenerationActivity, latestRunningActivity } from '../../../../../multihog/generation-activity.js';

const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'waiting_retry', 'awaiting_client_tool']);
const RUNNING_JOB_STATUSES = new Set(['running', 'waiting_retry', 'awaiting_client_tool']);
const TRACKER_JOB_KINDS = new Set(['state-tracker']);
const AGENT_JOB_KINDS = new Set([
    'lorebook-agent', 'lorebook-cleanup', 'map-updater', 'map-evolution', 'map-architect', 'world-progression', 'world-progression-recheck',
]);
const AGENT_TERMINALS = {
    'lorebook-agent': ['lorebook_agent', 'Lorebook Agent'],
    'lorebook-cleanup': ['lorebook_agent', 'Lorebook Cleanup'],
    'map-updater': ['map_updater', 'Map Updater'],
    'map-evolution': ['map_evolution', 'Map Evolution'],
    'map-architect': ['map_architect', 'Map Architect'],
};
const TERMINAL_TAB_BY_JOB_KIND = {
    'state-tracker': 'state_tracker',
    'lorebook-agent': 'lorebook_agent',
    'lorebook-cleanup': 'lorebook_agent',
    'map-updater': 'map_updater',
    'map-evolution': 'map_evolution',
    'map-architect': 'map_architect',
};

function hasActiveJob(jobs, kinds) {
    return jobs.some(job => kinds.has(job?.kind) && ACTIVE_JOB_STATUSES.has(job?.status));
}

function activeWorkingTabs(run, terminal, jobs) {
    if (terminal) return [];
    const tabs = new Set();
    for (const job of jobs) {
        const tab = TERMINAL_TAB_BY_JOB_KIND[job?.kind];
        if (tab && RUNNING_JOB_STATUSES.has(job?.status)) tabs.add(tab);
    }
    const runningActivity = latestRunningActivity(run);
    if (runningActivity?.terminalSource && runningActivity.type !== 'finish' && runningActivity.type !== 'error') {
        tabs.add(runningActivity.terminalSource);
    }
    return [...tabs].sort();
}

/** Status is not evidence of a state commit. Only the committed feed adopts state. */
export function createServerRunSync({ getActiveChatId, setTrackerBusy, setAgentBusy,
    setWorkingTabs = () => {}, onTrackerProgress = () => {}, onAgentProgress = () => {} }) {
    let activeChatId = String(getActiveChatId() || '');
    let trackerBusy = false;
    let agentBusy = false;
    let workingTabsKey = '';
    const seen = new Map();
    const setBusy = (tracker, agent, workingTabs = []) => {
        if (tracker !== trackerBusy) { trackerBusy = tracker; setTrackerBusy(tracker); }
        if (agent !== agentBusy) { agentBusy = agent; setAgentBusy(agent); }
        const nextTabs = [...new Set(workingTabs)].sort();
        const nextKey = nextTabs.join(',');
        if (nextKey !== workingTabsKey) { workingTabsKey = nextKey; setWorkingTabs(nextTabs); }
    };
    const reset = () => {
        activeChatId = String(getActiveChatId() || '');
        seen.clear();
        setBusy(false, false, []);
    };
    function applyServerRunSnapshot(run) {
        if (activeChatId !== String(getActiveChatId() || '')) reset();
        if (!run?.id || !run?.chatId || run.chatId !== activeChatId) return;
        const previous = seen.get(run.id);
        const updatedAt = Number(run.updatedAt || 0);
        const createdAt = Number(run.createdAt || 0);
        if (previous && (updatedAt < previous.updatedAt
            || (updatedAt === previous.updatedAt && previous.terminal))) return;
        const terminal = TERMINAL_RUN_STATUSES.has(run.status);
        const jobs = Array.isArray(run.jobs) ? run.jobs : [];
        const activity = run.activity || [];
        const metadata = { chatId: run.chatId, generationId: run.id, variantId: run.selectedVariantId || null, serverOwned: true };
        for (const item of activity) {
            if (item.sequence <= (previous?.activitySequence || 0)) continue;
            const step = describeGenerationActivity(item);
            if (step?.terminalSource) onAgentProgress(step.type, step.content, { ...metadata, source: step.terminalSource,
                jobId: item.jobId, timestamp: item.timestamp });
        }
        const agentJobs = new Map();
        for (const job of jobs.filter(job => job.id && Object.hasOwn(AGENT_TERMINALS, job.kind))) {
            const signature = `${job.status}:${job.attempts || 0}`;
            agentJobs.set(job.id, signature);
            if (previous?.agentJobs?.get(job.id) === signature || job.status === 'queued') continue;
            const stages = activity.filter(item => item.jobId === job.id && item.attempt === job.attempts);
            if (job.status === 'running' && stages.length) continue;
            if (['waiting_retry', 'failed'].includes(job.status) && stages.at(-1)?.stage?.startsWith('revision-')) continue;
            const [source, label] = AGENT_TERMINALS[job.kind];
            let type = 'progress';
            let content = `${label} is ${job.attempts > 1 ? 'retrying' : 'running'}…`;
            if (job.status === 'succeeded') {
                if (job.output?.skipped && !job.output?.changed && !stages.length && run.mode !== 'manual') continue;
                type = 'finish';
                content = job.output?.changed ? `${label} saved changes.` : `${label} finished with no changes.`;
            } else if (['waiting_retry', 'failed'].includes(job.status)) {
                type = 'error';
                const detail = job.error?.message ? ` ${job.error.message}` : '';
                content = job.status === 'waiting_retry' ? `${label} will retry.${detail}` : `${label} failed.${detail}`;
            } else if (['cancelled', 'waived'].includes(job.status)) {
                type = 'finish';
                content = `${label} work was ${job.status === 'cancelled' ? 'stopped' : 'skipped'}.`;
            }
            onAgentProgress(type, content, { ...metadata, source, jobId: job.id, timestamp: job.completedAt });
        }
        const trackerJobs = new Map();
        for (const job of jobs.filter(job => job.id && TRACKER_JOB_KINDS.has(job.kind))) {
            const signature = `${job.status}:${job.attempts || 0}`;
            trackerJobs.set(job.id, signature);
            if (previous?.trackerJobs?.get(job.id) === signature) continue;
            const type = job.status === 'succeeded' ? 'result'
                : ['failed', 'waiting_retry'].includes(job.status) ? 'error'
                    : job.status === 'cancelled' ? 'finish' : 'thought';
            const content = job.status === 'succeeded' ? job.output?.changed ? 'State Tracker committed an update.' : 'State Tracker needed no changes.'
                : job.status === 'waiting_retry' ? `Tracker attempt failed; server retry is scheduled. ${job.error?.message || ''}`
                    : job.status === 'failed' ? job.error?.message || 'State Tracker failed; use Retry or Stop.'
                        : job.status === 'cancelled' ? 'Remaining Tracker work was stopped.' : `State Tracker: ${job.status}.`;
            onTrackerProgress(type, content, { ...metadata, jobId: job.id });
        }
        for (const [id, entry] of seen) {
            if (id === run.id || entry.terminal) continue;
            const superseded = (createdAt > 0 && entry.createdAt > 0 && createdAt > entry.createdAt)
                || (!terminal && updatedAt > entry.updatedAt);
            if (superseded) {
                seen.set(id, { ...entry, terminal: true, tracker: false, agent: false, workingTabs: [] });
            }
        }
        seen.delete(run.id);
        seen.set(run.id, { updatedAt, createdAt, terminal, trackerJobs, agentJobs, activitySequence: activity.at(-1)?.sequence || 0,
            tracker: !terminal && hasActiveJob(jobs, TRACKER_JOB_KINDS),
            agent: !terminal && (hasActiveJob(jobs, AGENT_JOB_KINDS)
                || latestRunningActivity(run)?.terminalSource === 'map_architect'),
            workingTabs: activeWorkingTabs(run, terminal, jobs) });
        while (seen.size > 128) seen.delete(seen.keys().next().value);
        const states = [...seen.values()];
        setBusy(states.some(state => state.tracker), states.some(state => state.agent), states.flatMap(state => state.workingTabs));
    }
    applyServerRunSnapshot.reset = reset;
    return applyServerRunSnapshot;
}

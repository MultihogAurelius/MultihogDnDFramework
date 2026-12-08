import { describeGenerationActivity, latestRunningActivity } from '../../../../../multihog/generation-activity.js';

const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'waiting_retry', 'awaiting_client_tool']);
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

function hasActiveJob(jobs, kinds) {
    return jobs.some(job => kinds.has(job?.kind) && ACTIVE_JOB_STATUSES.has(job?.status));
}

/** Status is not evidence of a state commit. Only the committed feed adopts state. */
export function createServerRunSync({ getActiveChatId, setTrackerBusy, setAgentBusy,
    onTrackerProgress = () => {}, onAgentProgress = () => {} }) {
    let activeChatId = String(getActiveChatId() || '');
    let trackerBusy = false;
    let agentBusy = false;
    const seen = new Map();
    const setBusy = (tracker, agent) => {
        if (tracker !== trackerBusy) { trackerBusy = tracker; setTrackerBusy(tracker); }
        if (agent !== agentBusy) { agentBusy = agent; setAgentBusy(agent); }
    };
    const reset = () => {
        activeChatId = String(getActiveChatId() || '');
        seen.clear();
        setBusy(false, false);
    };
    function applyServerRunSnapshot(run) {
        if (activeChatId !== String(getActiveChatId() || '')) reset();
        if (!run?.id || !run?.chatId || run.chatId !== activeChatId) return;
        const previous = seen.get(run.id);
        const updatedAt = Number(run.updatedAt || 0);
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
                type = 'finish';
                content = job.output?.changed ? `${label} saved changes.` : `${label} finished with no changes.`;
                if (job.kind === 'map-updater' && job.output?.skipped === 'not_due' && !stages.length) continue;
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
        seen.delete(run.id);
        seen.set(run.id, { updatedAt, terminal, trackerJobs, agentJobs, activitySequence: activity.at(-1)?.sequence || 0,
            tracker: !terminal && hasActiveJob(jobs, TRACKER_JOB_KINDS),
            agent: !terminal && (hasActiveJob(jobs, AGENT_JOB_KINDS)
                || latestRunningActivity(run)?.terminalSource === 'map_architect') });
        while (seen.size > 128) seen.delete(seen.keys().next().value);
        const states = [...seen.values()];
        setBusy(states.some(state => state.tracker), states.some(state => state.agent));
    }
    applyServerRunSnapshot.reset = reset;
    return applyServerRunSnapshot;
}

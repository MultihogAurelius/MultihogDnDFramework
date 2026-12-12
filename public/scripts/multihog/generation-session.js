import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import {
    abortServerGeneration, applyRunSnapshotToChatIdentity, continueServerGenerationStale,
    followGenerationEvents, getActiveServerGeneration, getServerGeneration, isNarratorCommitted,
    isTerminalGenerationStatus, retryServerGeneration, startServerGeneration, startServerTrackerTask, startServerEvolutionTask, startServerLorebookTask, startServerUpdaterTask, startServerWorldTask, startServerArchitectTask,
} from '../generation-client.js';
import { latestRunningActivity } from './generation-activity.js';

const REQUIRED_FAILURES = run => (run?.jobs || []).filter(job => job.required && job.status === 'failed');
const UNWAIVABLE_JOBS = new Set(['narrator', 'prompt-snapshot', 'derived-rebuild-context']);
const MANUAL_LABELS = { 'state-tracker': 'State Tracker', 'map-evolution': 'Map Evolution', 'lorebook-agent': 'Lorebook Agent', 'map-updater': 'Map Updater', 'world-progression': 'World Progression', 'map-architect': 'Map Architect' };
const manualLabel = run => MANUAL_LABELS[run.agentKind] || MANUAL_LABELS[(run.jobs || []).find(job => MANUAL_LABELS[job.kind])?.kind] || 'Agent';
const isMapArchitectRun = run => run?.mode === 'manual'
    && (run.agentKind === 'map-architect' || (run.jobs || []).some(job => job.kind === 'map-architect'));
const jobLabel = kind => MANUAL_LABELS[kind] || String(kind).replaceAll('-', ' ');
const isUnresolved = run => !!run?.id && (!isTerminalGenerationStatus(run.status) || run.status === 'barrier_failed');

function activeJobLabel(run) {
    const jobs = (run?.jobs || []).filter(job => job.required
        && !['succeeded', 'waived', 'cancelled'].includes(job.status));
    const running = jobs.find(job => ['running', 'waiting_retry', 'awaiting_client_tool'].includes(job.status)) || jobs[0];
    if (running?.kind) return jobLabel(running.kind);
    if (run?.mode === 'manual') return manualLabel(run);
    return '';
}

/** A small UI description, not another persistence or recovery authority. */
export function describeGenerationSession({ run = null, error = null, preparing = false, acting = false, showReplySaved = false, blockedTask = null } = {}) {
    if (error) return { kind: 'connection-error', text: acting ? 'Reconnecting to turn status…' : error.message || 'Turn status could not be read.',
        actions: ['reconnect'], disabled: acting };
    if (preparing) {
        if (isMapArchitectRun(run)) {
            return { kind: 'working', icon: 'fa-screwdriver-wrench',
                text: 'Map Architect · Starting map generation…', actions: [] };
        }
        if (!showReplySaved) return { kind: 'idle', actions: [] };
        return { kind: 'working', text: 'Waiting for the preceding turn and queuing generation…', actions: [] };
    }
    if (!run || ['finalized', 'aborted', 'failed'].includes(run.status)) return { kind: 'idle', actions: [] };
    const blockedPrefix = blockedTask ? `${blockedTask} couldn’t start. ` : '';
    const failed = REQUIRED_FAILURES(run);
    if (run.status === 'barrier_failed') {
        const replySaved = isNarratorCommitted(run);
        const requiredWorkFailed = run.mode === 'rebuild' ? 'Campaign rebuild failed; the next generation is blocked.'
            : 'Reply saved. Required turn processing failed; the next generation is blocked.';
        const message = run.mode === 'manual'
            ? `Manual ${manualLabel(run)} work failed. Retry it or stop the remaining work.`
            : replySaved ? requiredWorkFailed : 'Generation failed. Retry this turn or stop it.';
        return {
            kind: 'blocked', text: blockedPrefix + message,
            failures: failed.map(job => ({ kind: jobLabel(job.kind), message: job.error?.message || job.error?.code || 'Failed' })),
            actions: ['retry', ...(replySaved && failed.length
                && failed.every(job => !UNWAIVABLE_JOBS.has(job.kind)) ? ['continue-stale'] : []),
            ...(!replySaved || run.mode === 'rebuild' ? ['stop'] : [])],
            ...(run.mode === 'rebuild' ? { stopLabel: 'Stop rebuild' } : {}),
            disabled: acting,
        };
    }
    if (run.status === 'awaiting_client_tool') return { kind: 'client-tool',
        text: blockedPrefix + 'Narrator is waiting for a third-party browser tool. Its client must return, or this turn can be stopped.',
        actions: ['stop'], disabled: acting };
    const activity = latestRunningActivity(run);
    if (activity) {
        const isMapActivity = activity.source === 'map-architect';
        if (!showReplySaved && !blockedTask && run.mode !== 'rebuild' && !isMapActivity) return { kind: 'idle', actions: [] };
        const icon = activity.type === 'finish' ? 'fa-circle-check'
            : activity.type === 'error' ? 'fa-circle-exclamation' : 'fa-screwdriver-wrench';
        const stoppable = run.mode === 'manual' || run.mode === 'rebuild' || isNarratorCommitted(run);
        return { kind: 'working', icon, text: `${blockedPrefix}${activity.label} · ${activity.content}`,
            actions: stoppable ? ['stop'] : [],
            ...(run.mode === 'rebuild' ? { stopLabel: 'Stop rebuild' }
                : run.mode === 'manual' && isMapArchitectRun(run) ? { stopLabel: 'Stop map generation' }
                    : run.mode !== 'manual' && isNarratorCommitted(run) ? { stopLabel: 'Stop remaining work' } : {}),
            disabled: acting };
    }
    const jobs = (run.jobs || []).filter(job => job.required
        && !['succeeded', 'waived', 'cancelled'].includes(job.status));
    const names = [...new Set(jobs.map(job => job.kind))];
    if (run.mode === 'manual') {
        if (isMapArchitectRun(run)) {
            const retrying = jobs.find(job => job.status === 'waiting_retry' || (job.status === 'running' && job.error));
            const failures = retrying?.error?.message ? [{ kind: 'Map Architect', message: retrying.error.message }] : [];
            const detail = retrying?.status === 'waiting_retry' ? 'Waiting to retry map generation…'
                : retrying ? 'Retrying map generation…' : 'Generating a map…';
            return { kind: 'working', icon: 'fa-screwdriver-wrench',
                text: `${blockedPrefix}Map Architect · ${detail}`,
                ...(failures.length ? { failures } : {}),
                actions: ['stop'], stopLabel: 'Stop map generation', disabled: acting };
        }
        if (!showReplySaved && !blockedTask) return { kind: 'idle', actions: [] };
        return { kind: 'working',
            text: `${blockedPrefix}${manualLabel(run)} is working: ${jobs.length} required jobs remain.`,
            actions: ['stop'], disabled: acting };
    }
    if (run.mode === 'rebuild') return { kind: 'working',
        text: `${blockedPrefix}Rebuilding campaign state: ${jobs.length} required jobs remain${names.length ? ' (' + names.join(', ') + ')' : ''}.`,
        actions: ['stop'], stopLabel: 'Stop rebuild', disabled: acting };
    if (isNarratorCommitted(run)) {
        const retrying = jobs.find(job => job.status === 'waiting_retry' || (job.status === 'running' && job.error));
        if (blockedTask || retrying) {
            const job = retrying || jobs.find(job => job.status === 'running') || jobs[0];
            const progress = job?.status === 'waiting_retry' ? `Waiting to retry ${jobLabel(job.kind)}.`
                : retrying ? `Retrying ${jobLabel(retrying.kind)}.`
                    : job?.status === 'running' ? `${jobLabel(job.kind)} is still running.`
                        : job ? `Waiting for ${jobLabel(job.kind)}.` : 'Required work is finishing.';
            const failures = retrying?.error?.message ? [{ kind: jobLabel(retrying.kind), message: retrying.error.message }] : [];
            return { kind: 'working', text: `${blockedPrefix}The previous reply is saved. ${progress}`, failures,
                actions: ['stop'], stopLabel: 'Stop remaining work', disabled: acting };
        }
        if (!showReplySaved) return { kind: 'idle', actions: [] };
        return { kind: 'working', text: `Reply saved. Processing turn${names.length ? ': ' + names.join(', ') : '…'}`,
            actions: ['stop'], stopLabel: 'Stop remaining work', disabled: acting };
    }
    if (!showReplySaved && !blockedTask) return { kind: 'idle', actions: [] };
    return { kind: 'working', text: blockedPrefix + 'Narrator is generating…', actions: [], disabled: acting };
}

/** One foreground viewer. SQLite owns the run; detaching never aborts it. */
export function createGenerationSession({
    view = {}, getIdentity = getChatIdentity, getViewSignal = getChatViewSignal,
    discover = getActiveServerGeneration, start = startServerGeneration, startTracker = startServerTrackerTask, follow = followGenerationEvents,
    startEvolution = startServerEvolutionTask, startLorebook = startServerLorebookTask, startUpdater = startServerUpdaterTask, startWorld = startServerWorldTask, startArchitect = startServerArchitectTask,
    read = getServerGeneration, abort = abortServerGeneration, retry = retryServerGeneration,
    waive = continueServerGenerationStale, adoptIdentity = applyRunSnapshotToChatIdentity,
    requestOptions = () => ({}), showReplySaved = () => false,
} = {}) {
    const transportOptions = options => ({ fetchImpl: multihogFetch, ...options, ...requestOptions() });
    let active = null;
    const owns = session => active === session && !session.signal.aborted
        && getIdentity().state === 'loaded' && getIdentity().chatId === session.chatId;
    const status = session => {
        if (owns(session)) view.onStatus?.(describeGenerationSession({ ...session, showReplySaved: showReplySaved() }), session.run);
    };
    function busy(session, value) {
        if (!owns(session) || session.busy === value) return;
        session.busy = value;
        view.onBusy?.(value, session.run);
    }
    function detach() {
        const session = active;
        if (!session) return;
        // Release this view before a replacement can acquire its controls.
        if (session.busy) view.onBusy?.(false, session.run);
        active = null;
        session.signal.removeEventListener('abort', detach);
        session.stream?.close();
        session.settle?.({ detached: true, chatId: session.chatId, runId: session.run?.id });
        view.onStatus?.({ kind: 'idle', actions: [] }, null);
    }
    function capture() {
        detach();
        const identity = getIdentity();
        if (identity.state !== 'loaded' || !identity.chatId) return null;
        const session = { chatId: identity.chatId, signal: getViewSignal(), run: null,
            busy: false, narratorCommitted: false, error: null, acting: false, preparing: false };
        active = session;
        session.signal.addEventListener('abort', detach, { once: true });
        return session;
    }
    function result(run) {
        return { runId: run?.id, chatId: run?.chatId, userMessageId: run?.userMessageId,
            assistantMessageId: run?.assistantMessageId, selectedVariantId: run?.selectedVariantId, ...(run?.mode === 'manual' ? {
                status: run.status, changed: (run.jobs || []).some(job => job.output?.changed),
                jobs: structuredClone(run.jobs || []),
                levelUp: (run.jobs || []).some(job => job.output?.levelUp),
                jobResults: (run.jobs || []).map(job => ({ kind: job.kind, output: job.output })),
            } : {}) };
    }
    function renderPreview(session, durableRun = null) {
        const { run, preview } = session;
        if (!preview || session.narratorCommitted || run.selectedVariantId || run.mode === 'manual'
            || !['queued', 'streaming'].includes(run.status)
            || preview.revision < Number(run.draft?.revision || 0)) return false;
        view.onSnapshot?.({
            ...run,
            status: 'streaming',
            draft: { ...run.draft, ...preview },
            interruptMessages: preview.payload.interruptMessages,
        }, { renderMessage: true, livePreview: true, durableRun });
        return true;
    }

    function snapshot(session, run) {
        if (!owns(session) || run?.chatId !== session.chatId || run.id !== session.run?.id) return;
        if (Number(run.updatedAt || 0) < Number(session.run.updatedAt || 0)) return;
        if ((run.activity?.at(-1)?.sequence || 0) < (session.run.activity?.at(-1)?.sequence || 0)
            && !isTerminalGenerationStatus(run.status)) return;
        if (session.run.selectedVariantId && !run.selectedVariantId) return;
        if (run.draft && session.run.draft && Number(run.draft.revision) < Number(session.run.draft.revision)) return;
        session.run = run;
        session.error = null;
        adoptIdentity(run);
        if (!renderPreview(session, run)) {
            session.preview = null;
            view.onSnapshot?.(run, { renderMessage: run.mode !== 'manual' && !session.narratorCommitted });
        }
        if (isNarratorCommitted(run)) {
            session.narratorCommitted = true;
            busy(session, false);
            session.settle?.(result(run));
        }
        if (isTerminalGenerationStatus(run.status)) {
            busy(session, false);
            if (!session.narratorCommitted && (run.status === 'barrier_failed' || (run.mode === 'manual' && run.status === 'failed'))) {
                const error = Object.assign(new Error(run.error?.message || 'Generation failed.'),
                    { code: run.error?.code || 'TURN_BARRIER_FAILED', runId: run.id });
                session.reject?.(error);
            } else session.settle?.(result(run));
        }
        status(session);
    }
    function failed(session, error) {
        if (!owns(session)) return;
        session.error = error;
        busy(session, false);
        status(session);
        session.reject?.(error);
    }
    function observe(session, stream) {
        session.stream?.close();
        session.stream = stream;
        void (async () => {
            try {
                for await (const event of stream.events()) {
                    if (!owns(session) || session.stream !== stream) break;
                    if (event.type === 'generation:snapshot') snapshot(session, event.data);
                    if (event.type === 'generation:preview' && event.data?.payload) {
                        session.preview = event.data;
                        if (!renderPreview(session)) session.preview = null;
                    }
                    if (event.type === 'generation:error') {
                        throw Object.assign(new Error(event.data?.error || 'Generation connection failed.'),
                            { code: event.data?.code || 'GENERATION_STREAM_FAILED' });
                    }
                    // Durable snapshots describe completion. Do not treat a lifecycle event for
                    // another run or the Narrator's finalization as the whole turn's terminal state.
                }
            } catch (error) { if (session.stream === stream) failed(session, error); } finally { stream.close(); }
        })();
    }
    function attach(session, run) {
        session.stream?.close();
        session.stream = null;
        session.preparing = false;
        session.preview = null;
        session.run = run;
        if (run?.mode === 'rebuild') session.narratorCommitted = true;
        if (!session.narratorCommitted && !isTerminalGenerationStatus(run.status)) busy(session, true);
        snapshot(session, run);
        if (!isTerminalGenerationStatus(run.status)) observe(session, follow(run.id, transportOptions()));
    }
    async function discoverSession(session) {
        if (!session) return null;
        try {
            const run = await discover(session.chatId, { ...transportOptions(), signal: session.signal });
            if (!owns(session)) return null;
            // A loaded, committed reply already belongs to the user; do not overwrite later edits.
            session.narratorCommitted = isNarratorCommitted(run) || run?.mode === 'rebuild';
            if (run) attach(session, run);
            else {
                session.error = null;
                session.run = null;
                status(session);
            }
            return run;
        } catch (error) { failed(session, error); return null; }
    }
    function submit(options, starter = start, taskKind) {
        const task = MANUAL_LABELS[taskKind];
        const blockedError = (reason = 'Another turn or task is unfinished. Check the status above the message box.') =>
            Object.assign(new Error(`${task} couldn’t start. ${reason}`), { code: 'GENERATION_IN_PROGRESS' });
        if (task && active && owns(active) && !active.error && isUnresolved(active.run)) {
            active.blockedTask = task;
            status(active);
            return Promise.reject(blockedError());
        }
        if (active?.busy || active?.preparing || active?.acting) return Promise.reject(Object.assign(new Error('This chat is already generating.'),
            { code: 'GENERATION_IN_PROGRESS' }));
        if (active?.error) return Promise.reject(Object.assign(new Error('Reconnect to turn status before generating.'),
            { code: 'GENERATION_RECONNECT_REQUIRED' }));
        if (!task && active && owns(active) && isUnresolved(active.run)) {
            status(active);
            if (active.run.status === 'barrier_failed') {
                return Promise.reject(Object.assign(
                    new Error('Required post-turn work failed. Retry or continue from the turn status banner before sending.'),
                    { code: 'TURN_BARRIER_FAILED', runId: active.run.id },
                ));
            }
            const label = activeJobLabel(active.run);
            return Promise.reject(Object.assign(
                new Error(`${label || 'An agent job'} is still running. Check the terminal in Lorebook Agent and wait for it to finish before sending.`),
                { code: 'TURN_BARRIER_PENDING', runId: active.run.id },
            ));
        }
        const session = capture();
        if (!session) return Promise.reject(new Error('A loaded chat is required.'));
        if (task) session.run = { mode: 'manual', chatId: session.chatId, agentKind: taskKind };
        session.preparing = true;
        busy(session, true);
        status(session);
        return new Promise((resolve, reject) => {
            session.settle = resolve; session.reject = reject;
            void (async () => {
                try {
                    const queued = await starter({ ...transportOptions(options), signal: session.signal });
                    if (!owns(session)) { queued.close(); return; }
                    session.preparing = false;
                    session.run = { ...queued, id: queued.runId, chatRevision: queued.revision ?? queued.chatRevision,
                        ...(taskKind && !queued.agentKind ? { agentKind: taskKind } : {}) };
                    if (queued.mode !== 'manual') view.onQueued?.(queued, options);
                    status(session);
                    observe(session, queued);
                } catch (error) {
                    if (!owns(session)) return;
                    session.preparing = false;
                    const conflict = task && error.code === 'GENERATION_IN_PROGRESS';
                    if (conflict || error.code === 'TURN_BARRIER_FAILED') {
                        const run = await discover(session.chatId, { ...transportOptions(), signal: session.signal });
                        if (!owns(session)) return;
                        reject(conflict ? blockedError(run ? undefined : 'Another task was finishing. Try again.') : error);
                        session.settle = null;
                        session.reject = null;
                        session.blockedTask = task;
                        busy(session, false);
                        if (run) {
                            session.narratorCommitted = isNarratorCommitted(run);
                            attach(session, run);
                        } else {
                            session.run = null;
                            status(session);
                        }
                    } else failed(session, error);
                }
            })().catch(error => failed(session, error));
        });
    }
    async function act(action, { confirm } = {}) {
        const session = active;
        if (!session || !owns(session) || session.acting) return false;
        if (action === 'reconnect') {
            session.acting = true;
            status(session);
            try {
                if (view.onReload) await view.onReload();
                else await discoverSession(session);
                return active?.chatId === session.chatId && owns(active) && !active.error;
            } catch (error) {
                if (owns(session)) view.onActionError?.(error);
                return false;
            } finally {
                if (owns(session)) { session.acting = false; status(session); }
            }
        }
        const run = session.run;
        if (!run?.id) return false;
        session.acting = true; status(session);
        try {
            const options = { ...transportOptions(), expectedRevision: run.chatRevision, mutationId: generateUuid() };
            if (action === 'stop') {
                const cancelPostTurn = run.mode !== 'manual' && run.mode !== 'rebuild' && isNarratorCommitted(run);
                await abort(run.id, cancelPostTurn ? { ...options, cancelPostTurn: true } : options);
            }
            else if (action === 'retry') await retry(run.id, options);
            else if (action === 'continue-stale') {
                const jobIds = REQUIRED_FAILURES(run).map(job => job.id);
                const inputRevisions = structuredClone(run.inputRevisions || {});
                if (!jobIds.length) return false;
                if (confirm && !await confirm()) return false;
                if (!owns(session) || session.run !== run) return false;
                await waive(run.id, { ...options, jobIds, inputRevisions });
            } else return false;
            const updated = await read(run.id, options);
            if (owns(session)) attach(session, updated);
            return action !== 'stop' || updated.status === 'aborted';
        } catch (error) {
            // Rejected actions leave the existing view and Stop control intact.
            if (owns(session)) {
                view.onActionError?.(error);
                // An acknowledgement may have been lost. Observe SQLite before offering another action.
                try {
                    const updated = await read(run.id, transportOptions());
                    if (owns(session)) attach(session, updated);
                } catch (readError) { failed(session, readError); }
            }
            return false;
        } finally { if (owns(session)) { session.acting = false; status(session); } }
    }
    return { open: () => discoverSession(capture()), submit, submitTracker: options => submit(options, startTracker, 'state-tracker'),
        submitEvolution: options => submit(options, startEvolution, 'map-evolution'), submitLorebook: options => submit(options, startLorebook, 'lorebook-agent'),
        submitUpdater: options => submit(options, startUpdater, 'map-updater'), submitWorld: options => submit(options, startWorld, 'world-progression'),
        submitArchitect: options => submit(options, startArchitect, 'map-architect'), detach, act,
        get run() { return active?.run || null; } };
}

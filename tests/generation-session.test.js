import { describe, expect, jest, test } from '@jest/globals';
import { createGenerationSession, describeGenerationSession } from '../public/scripts/multihog/generation-session.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function stream() {
    const queue = []; let wake, closed = false;
    return { close: jest.fn(() => { closed = true; wake?.(); }),
        push(data, type = 'generation:snapshot') { queue.push({ type, data }); wake?.(); },
        async *events() { while (!closed) {
            if (!queue.length) await new Promise(resolve => { wake = resolve; });
            if (closed) return;
            yield queue.shift();
        } } };
}
const running = (chatId = 'A') => ({ id: `run-${chatId}`, chatId, chatRevision: 3, status: 'streaming',
    assistantMessageId: 'assistant', userMessageId: 'user', jobs: [] });
const committed = (chatId = 'A') => ({ ...running(chatId), selectedVariantId: 'variant',
    assistantMessage: { payload: { mes: 'Saved.' } } });
const blocked = () => ({ ...committed(), status: 'barrier_failed', inputRevisions: { chat: 3, tracker: 2 },
    jobs: [{ id: 'tracker-job', kind: 'state-tracker', status: 'failed', required: true, error: { message: 'Fixture failure' } }] });
function fixture(overrides = {}) {
    let chatId = 'A', navigation = new AbortController();
    const streams = [], view = { onBusy: jest.fn(), onStatus: jest.fn(), onQueued: jest.fn(), onSnapshot: jest.fn(), onActionError: jest.fn() };
    const transport = { discover: jest.fn(async () => null), adoptIdentity: jest.fn(),
        follow: jest.fn(() => { const next = stream(); streams.push(next); return next; }),
        start: jest.fn(async () => { const next = stream(); streams.push(next); return { ...running(), runId: 'run-A', ...next }; }),
        abort: jest.fn(), retry: jest.fn(), waive: jest.fn(), read: jest.fn(async () => running()), ...overrides };
    const session = createGenerationSession({ view, ...transport,
        getIdentity: () => ({ chatId, state: 'loaded' }), getViewSignal: () => navigation.signal });
    return { session, transport, view, streams,
        navigate(next) { navigation.abort(); navigation = new AbortController(); chatId = next; } };
}

describe('foreground generation session', () => {
    test('shows the map tool phase in chat even with the progress banner disabled while gating non-map activities', () => {
        const run = { ...running(), jobs: [{ id: 'narrator', status: 'running', attempts: 2 }],
            activity: [{ jobId: 'narrator', attempt: 2, source: 'map-architect', stage: 'placement' }] };
        expect(describeGenerationSession({ run })).toMatchObject({ kind: 'working', icon: 'fa-screwdriver-wrench',
            text: 'Map Architect · Populating the map…', actions: [] });
        expect(describeGenerationSession({ run, showReplySaved: true })).toMatchObject({ kind: 'working', icon: 'fa-screwdriver-wrench',
            text: 'Map Architect · Populating the map…', actions: [] });
        run.jobs[0].attempts = 3;
        expect(describeGenerationSession({ run })).toEqual({ kind: 'idle', actions: [] });
        expect(describeGenerationSession({ run, showReplySaved: true }).text).toBe('Narrator is generating…');

        const diceRun = { ...running(), jobs: [{ id: 'narrator', status: 'running', attempts: 1 }],
            activity: [{ jobId: 'narrator', attempt: 1, source: 'dice', stage: 'tool-start' }] };
        expect(describeGenerationSession({ run: diceRun })).toEqual({ kind: 'idle', actions: [] });
        expect(describeGenerationSession({ run: diceRun, showReplySaved: true })).toMatchObject({ kind: 'working',
            text: 'Dice Roll · Running…' });

        const updaterRun = { ...committed(), jobs: [{ id: 'updater', kind: 'map-updater', required: true, status: 'running', attempts: 1 }],
            activity: [{ jobId: 'updater', attempt: 1, source: 'map-updater', stage: 'updater-review' }] };
        expect(describeGenerationSession({ run: updaterRun })).toEqual({ kind: 'idle', actions: [] });
        expect(describeGenerationSession({ run: updaterRun, showReplySaved: true })).toMatchObject({ kind: 'working',
            text: 'Map Updater · Reviewing the map against recent events…' });
    });
    test('reload discovers a draft without starting or duplicating a user message', async () => {
        const f = fixture({ discover: jest.fn(async () => running()) });
        await f.session.open();
        expect(f.transport.start).not.toHaveBeenCalled();
        expect(f.view.onQueued).not.toHaveBeenCalled();
        expect(f.view.onSnapshot).toHaveBeenCalledWith(running(), { renderMessage: true });
        expect(f.view.onBusy).toHaveBeenLastCalledWith(true, running());
        f.session.detach(); expect(f.transport.abort).not.toHaveBeenCalled();
    });

    test('completed replies are not overwritten on reattachment or later job snapshots', async () => {
        const f = fixture({ discover: jest.fn(async () => committed()) });
        await f.session.open();
        f.streams[0].push({ ...committed(), status: 'finalized' }); await tick();
        expect(f.view.onSnapshot.mock.calls.map(call => call[1].renderMessage)).toEqual([false, false]);
        expect(f.view.onBusy).not.toHaveBeenCalled();
        f.session.detach();
    });

    test('renders live text between checkpoints and uses the committed reply when it arrives', async () => {
        const checkpoint = { ...running(), draft: { revision: 1, payload: { mes: 'Hello' } } };
        const f = fixture({ discover: async () => checkpoint });
        await f.session.open();
        const preview = { revision: 1, payload: { mes: 'Hello there', extra: { reasoning: 'Thinking' } } };
        f.streams[0].push(preview, 'generation:preview');
        await tick();
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ draft: preview }),
            expect.objectContaining({ livePreview: true }));
        expect(f.transport.adoptIdentity).toHaveBeenCalledTimes(1);

        f.streams[0].push(checkpoint);
        await tick();
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ draft: preview }),
            expect.objectContaining({ durableRun: checkpoint }));
        f.streams[0].push(committed());
        await tick();
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(committed(), { renderMessage: true });
        f.streams[0].push(preview, 'generation:preview');
        await tick();
        expect(f.view.onSnapshot).toHaveBeenCalledTimes(4);
        f.session.detach();
    });

    test('saved reply progress is hidden by default and opt-in without hiding failures', async () => {
        const run = { ...committed(), jobs: [{ kind: 'state-tracker', required: true, status: 'running' }] };
        const hidden = fixture({ discover: async () => run });
        await hidden.session.open();
        expect(hidden.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, run);
        hidden.streams[0].push(blocked()); await tick();
        expect(hidden.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'blocked', actions: ['retry', 'continue-stale'] }), blocked());
        hidden.session.detach();

        const visible = fixture({ discover: async () => run, showReplySaved: () => true });
        await visible.session.open();
        expect(visible.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'working', text: 'Reply saved. Processing turn: state-tracker' }), run);
        visible.session.detach();
    });

    test('submission unlocks on durable reply, still observes the required jobs, and preserves hand edits', async () => {
        const f = fixture(); const pending = f.session.submit({ text: 'Proceed.' }); await tick();
        f.streams[0].push(running()); await tick();
        f.streams[0].push(committed());
        expect(await pending).toMatchObject({ runId: 'run-A', assistantMessageId: 'assistant' });
        expect(f.view.onBusy.mock.calls.map(call => call[0])).toEqual([true, false]);
        f.streams[0].push(blocked()); await tick();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'blocked', actions: ['retry', 'continue-stale'] }), blocked());
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(blocked(), { renderMessage: false });
        f.session.detach();
    });

    test('a second submission cannot detach an already-running Narrator', async () => {
        const f = fixture(); const first = f.session.submit({ text: 'First' }); await tick();
        await expect(f.session.submit({ text: 'Second' })).rejects.toMatchObject({ code: 'GENERATION_IN_PROGRESS' });
        expect(f.transport.start).toHaveBeenCalledTimes(1);
        expect(f.streams[0].close).not.toHaveBeenCalled();
        f.session.detach(); await first;
    });

    test('a submission during active post-turn jobs rejects with TURN_BARRIER_PENDING, keeps following the active run, and allows sending once finalized', async () => {
        const postTurn = {
            ...committed(),
            jobs: [
                { id: 'tracker-1', kind: 'state-tracker', required: true, status: 'succeeded' },
                { id: 'updater-1', kind: 'map-updater', required: true, status: 'running' },
            ],
        };
        const f = fixture();
        const first = f.session.submit({ text: 'First' }); await tick();
        f.streams[0].push(postTurn);
        await expect(first).resolves.toMatchObject({ runId: 'run-A' });

        await expect(f.session.submit({ text: 'Spammed' })).rejects.toMatchObject({
            code: 'TURN_BARRIER_PENDING',
            message: expect.stringMatching(/Map Updater.*Lorebook Agent/),
        });
        expect(f.transport.start).toHaveBeenCalledTimes(1);
        expect(f.streams[0].close).not.toHaveBeenCalled();

        const finalized = {
            ...postTurn,
            status: 'finalized',
            jobs: postTurn.jobs.map(job => ({ ...job, status: 'succeeded' })),
        };
        f.streams[0].push(finalized); await tick();

        const second = f.session.submit({ text: 'After finish' }); await tick();
        expect(f.transport.start).toHaveBeenCalledTimes(2);
        f.session.detach(); await second;
    });

    test('a submission while the active run is barrier_failed rejects with TURN_BARRIER_FAILED without detaching it', async () => {
        const f = fixture({ discover: jest.fn(async () => blocked()) });
        await f.session.open();
        await expect(f.session.submit({ text: 'While failed' })).rejects.toMatchObject({ code: 'TURN_BARRIER_FAILED' });
        expect(f.transport.start).not.toHaveBeenCalled();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'blocked' }), blocked());
        f.session.detach();
    });

    test('a preceding failed barrier rejects the unsent message and shows that earlier turn', async () => {
        const error = Object.assign(new Error('Blocked'), { code: 'TURN_BARRIER_FAILED' });
        const f = fixture({ start: jest.fn(async () => { throw error; }), discover: jest.fn(async () => blocked()) });
        await expect(f.session.submit({ text: 'Not queued' })).rejects.toBe(error);
        expect(f.view.onQueued).not.toHaveBeenCalled();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'blocked' }), blocked());
        f.session.detach();
    });

    test('a manual Tracker request shows the known blocker and keeps following it', async () => {
        const run = { ...committed(), jobs: [{ kind: 'lorebook-agent', required: true, status: 'running' }] };
        const f = fixture({ discover: async () => run, startTracker: jest.fn() });
        await f.session.open();

        await expect(f.session.submitTracker({})).rejects.toMatchObject({ code: 'GENERATION_IN_PROGRESS' });
        expect(f.transport.startTracker).not.toHaveBeenCalled();
        expect(f.streams[0].close).not.toHaveBeenCalled();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'working',
            text: 'State Tracker couldn’t start. The previous reply is saved. Lorebook Agent is still running.' }), run);

        f.streams[0].push({ ...run, status: 'finalized' });
        await tick();
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, expect.objectContaining({ status: 'finalized' }));
        f.session.detach();
    });

    test('a Tracker 409 from a newly discovered barrier shows recovery actions instead of Reconnect', async () => {
        const run = { ...blocked(), jobs: [{ kind: 'lorebook-agent', required: true, status: 'failed',
            error: { message: 'Provider sent invalid completion data.' } }] };
        const error = Object.assign(new Error('Unresolved generation'), { code: 'GENERATION_IN_PROGRESS' });
        const f = fixture({ startTracker: jest.fn(async () => { throw error; }), discover: async () => run });

        await expect(f.session.submitTracker({})).rejects.toMatchObject({ code: 'GENERATION_IN_PROGRESS' });
        expect(f.transport.startTracker).toHaveBeenCalledTimes(1);
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'blocked',
            actions: ['retry', 'continue-stale'], failures: [{ kind: 'Lorebook Agent', message: 'Provider sent invalid completion data.' }] }), run);
        f.session.detach();
    });

    test('an automatic retry remains visible with optional saved-reply progress turned off', () => {
        const run = { ...committed(), jobs: [{ kind: 'lorebook-agent', required: true, status: 'waiting_retry',
            error: { message: 'Provider sent invalid completion data.' } }] };

        expect(describeGenerationSession({ run })).toMatchObject({ kind: 'working',
            text: 'The previous reply is saved. Waiting to retry Lorebook Agent.', actions: ['stop'], stopLabel: 'Stop remaining work' });
    });

    test('late HTTP drafts cannot rewind a newer SSE checkpoint or unselect a committed reply', async () => {
        const f = fixture(); const submitted = f.session.submit({ text: 'Go' }); await tick();
        const draft = revision => ({ ...running(), draft: { revision, payload: { mes: String(revision) } } });
        f.streams[0].push(draft(3)); f.streams[0].push(draft(2)); await tick();
        expect(f.view.onSnapshot).toHaveBeenCalledTimes(1);
        expect(f.view.onSnapshot.mock.calls[0][0].draft.revision).toBe(3);
        f.streams[0].push(committed()); await submitted;
        f.streams[0].push(draft(4)); await tick();
        expect(f.session.run.selectedVariantId).toBe('variant');
        expect(f.view.onSnapshot).toHaveBeenCalledTimes(2);
        f.session.detach();
    });

    test('A → B → A discards old discovery and late snapshots; no old run releases new controls', async () => {
        const late = deferred(), f = fixture({ discover: jest.fn(() => late.promise) });
        const open = f.session.open();
        f.navigate('B'); f.navigate('A');
        const submitted = f.session.submit({ text: 'New visit' }); await tick();
        late.resolve(running()); await open;
        expect(f.transport.follow).not.toHaveBeenCalled();
        expect(f.view.onSnapshot).not.toHaveBeenCalled();
        expect(f.view.onBusy).toHaveBeenLastCalledWith(true, null);
        f.navigate('B'); expect(await submitted).toMatchObject({ detached: true });
        f.streams[0].push({ ...committed(), status: 'finalized' }); await tick();
        expect(f.transport.adoptIdentity).not.toHaveBeenCalled();
        expect(f.transport.abort).not.toHaveBeenCalled();
    });

    test('navigation releases a submission waiting for queue acknowledgement without cancelling its server job', async () => {
        const late = deferred(), f = fixture({ start: jest.fn(() => late.promise) });
        const submitted = f.session.submit({ text: 'Wait' });
        f.navigate('B'); expect(await submitted).toEqual({ detached: true, chatId: 'A', runId: undefined });
        const viewer = stream(); late.resolve({ ...running(), runId: 'run-A', ...viewer }); await tick();
        expect(viewer.close).toHaveBeenCalled();
        expect(f.view.onQueued).not.toHaveBeenCalled();
        expect(f.transport.abort).not.toHaveBeenCalled();
    });

    test('failed jobs survive reload as actionable state, with no automatic retry or toast', async () => {
        const f = fixture({ discover: jest.fn(async () => blocked()) }); await f.session.open();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(describeGenerationSession({ run: blocked() }), blocked());
        expect(f.transport.retry).not.toHaveBeenCalled();
        expect(f.transport.follow).not.toHaveBeenCalled();
        await f.session.act('retry');
        expect(f.transport.retry).toHaveBeenCalledWith('run-A', { expectedRevision: 3, mutationId: expect.any(String) });
        expect(f.transport.follow).toHaveBeenCalledWith('run-A', {});
        f.session.detach();
    });

    test('continue-stale names only required failed jobs and the exact inspected input revisions', async () => {
        const run = blocked(); run.jobs.push({ id: 'image', kind: 'image', status: 'failed', required: false });
        const f = fixture({ discover: jest.fn(async () => run), read: jest.fn(async () => ({ ...committed(), status: 'finalized' })) });
        await f.session.open(); await f.session.act('continue-stale');
        expect(f.transport.waive).toHaveBeenCalledWith('run-A', { jobIds: ['tracker-job'], inputRevisions: { chat: 3, tracker: 2 },
            expectedRevision: 3, mutationId: expect.any(String) });
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, expect.objectContaining({ status: 'finalized' }));
        f.session.detach();
    });

    test('waiver confirmation holds the action lock and cannot survive a chat switch', async () => {
        const f = fixture({ discover: jest.fn(async () => blocked()) });
        const confirmation = deferred();
        await f.session.open();
        const pending = f.session.act('continue-stale', { confirm: () => confirmation.promise });
        expect(await f.session.act('retry')).toBe(false);
        expect(f.transport.retry).not.toHaveBeenCalled();
        f.navigate('B');
        confirmation.resolve(true);
        expect(await pending).toBe(false);
        expect(f.transport.waive).not.toHaveBeenCalled();
    });

    test('an abort rejection does not hide Stop or pretend the server accepted it', async () => {
        const error = new Error('Already committed');
        const f = fixture({ discover: jest.fn(async () => running()), abort: jest.fn(async () => { throw error; }) });
        await f.session.open(); expect(await f.session.act('stop')).toBe(false);
        expect(f.view.onBusy.mock.calls.map(call => call[0])).toEqual([true]);
        expect(f.view.onActionError).toHaveBeenCalledWith(error);
        f.session.detach();
    });

    test('an acknowledged stop renders canonical swipe data and only then releases controls', async () => {
        const acknowledged = deferred();
        const run = { ...running(), mode: 'swipe', assistantMessage: { payload: { mes: 'Previous committed variant' } } };
        const aborted = { ...run, status: 'aborted', draft: null };
        const f = fixture({ discover: jest.fn(async () => run), abort: jest.fn(() => acknowledged.promise),
            read: jest.fn(async () => aborted) });
        await f.session.open(); const stopping = f.session.act('stop');
        expect(f.view.onBusy.mock.calls.map(call => call[0])).toEqual([true]);
        acknowledged.resolve(); expect(await stopping).toBe(true);
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(aborted, { renderMessage: true });
        expect(f.view.onBusy.mock.calls.map(call => call[0])).toEqual([true, false]);
        f.session.detach();
    });

    test('a manual task that finishes before Stop is acknowledged is reported as completed', async () => {
        const run = { ...running(), mode: 'manual', agentKind: 'lorebook-agent' };
        const finalized = { ...run, status: 'finalized' };
        const f = fixture({ discover: async () => run, abort: async () => ({ aborted: false }), read: async () => finalized });
        await f.session.open();

        expect(await f.session.act('stop')).toBe(false);
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, finalized);
        f.session.detach();
    });

    test('Stop before the first snapshot uses the queue acknowledgement revision and prevents a concurrent submission', async () => {
        const acknowledged = deferred(), viewer = stream();
        const f = fixture({ start: jest.fn(async () => ({ ...viewer, runId: 'run-A', chatId: 'A', revision: 7,
            status: 'queued', assistantMessageId: 'assistant' })), abort: jest.fn(() => acknowledged.promise),
        read: jest.fn(async () => ({ ...running(), status: 'aborted', chatRevision: 7 })) });
        const submitted = f.session.submit({ text: 'Proceed.' }); await tick();
        const stopped = f.session.act('stop');
        expect(f.transport.abort).toHaveBeenCalledWith('run-A', { expectedRevision: 7, mutationId: expect.any(String) });
        await expect(f.session.submit({ text: 'Duplicate' })).rejects.toMatchObject({ code: 'GENERATION_IN_PROGRESS' });
        acknowledged.resolve(); expect(await stopped).toBe(true);
        expect(await submitted).toMatchObject({ runId: 'run-A' });
        expect(viewer.close).toHaveBeenCalled();
        f.session.detach();
    });

    test('a Retry acknowledgement after navigation does not attach or render into the new chat', async () => {
        const acknowledged = deferred();
        const f = fixture({ discover: jest.fn(async () => blocked()), retry: jest.fn(() => acknowledged.promise) });
        await f.session.open(); const retrying = f.session.act('retry');
        f.navigate('B');
        const before = f.view.onStatus.mock.calls.length;
        acknowledged.resolve(); await retrying;
        expect(f.view.onStatus.mock.calls).toHaveLength(before);
        expect(f.transport.follow).not.toHaveBeenCalled();
        expect(f.transport.retry).toHaveBeenCalledWith('run-A', { expectedRevision: 3, mutationId: expect.any(String) });
    });

    test('status read failure is actionable and fails closed until reconnect', async () => {
        const f = fixture({ discover: jest.fn(async () => { throw new Error('Offline'); }) });
        await f.session.open();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'connection-error', actions: ['reconnect'] }), null);
        await expect(f.session.submit({ text: 'Unsafe' })).rejects.toMatchObject({ code: 'GENERATION_RECONNECT_REQUIRED' });
        f.transport.discover.mockResolvedValue(null); await f.session.act('reconnect');
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, null);
        f.session.detach();
    });

    test('Reconnect shows progress and blocks a second click while checking turn status', async () => {
        const pending = deferred();
        const discover = jest.fn().mockRejectedValueOnce(new Error('Offline')).mockReturnValueOnce(pending.promise);
        const f = fixture({ discover });
        await f.session.open();

        const reconnecting = f.session.act('reconnect');
        expect(f.view.onStatus).toHaveBeenCalledWith(expect.objectContaining({ text: 'Reconnecting to turn status…', disabled: true }), null);
        expect(await f.session.act('reconnect')).toBe(false);
        pending.resolve(null);
        expect(await reconnecting).toBe(true);
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, null);
        f.session.detach();
    });

    test('Narrator and prompt failures cannot be waived; browser tool waits are explicit', () => {
        const run = { ...blocked(), jobs: [{ id: 'narrator', kind: 'narrator', required: true, status: 'failed' }] };
        expect(describeGenerationSession({ run }).actions).toEqual(['retry']);
        expect(describeGenerationSession({ run: { ...running(), status: 'awaiting_client_tool' } }))
            .toMatchObject({ kind: 'client-tool', actions: ['stop'] });
    });

    test('rebuild status summarizes repeated jobs, offers Stop, and cannot waive a missing context', () => {
        const run = { ...committed(), mode: 'rebuild', jobs: [
            { id: 'one', kind: 'state-tracker', required: true, status: 'queued' },
            { id: 'two', kind: 'state-tracker', required: true, status: 'queued' },
        ] };
        expect(describeGenerationSession({ run })).toMatchObject({
            text: 'Rebuilding campaign state: 2 required jobs remain (state-tracker).',
            actions: ['stop'],
            stopLabel: 'Stop rebuild',
        });
        const failed = { ...run, status: 'barrier_failed', jobs: [
            { id: 'context', kind: 'derived-rebuild-context', required: true, status: 'failed' },
        ] };
        expect(describeGenerationSession({ run: failed })).toMatchObject({
            text: 'Campaign rebuild failed; the next generation is blocked.',
            actions: ['retry', 'stop'],
            stopLabel: 'Stop rebuild',
        });
    });

    test('stopping a committed post-turn run requests post-turn cancellation and stopping a rebuild never redraws messages', async () => {
        const postTurn = { ...committed(), jobs: [{ id: 'tracker', kind: 'state-tracker', required: true, status: 'running' }] };
        const f = fixture({
            discover: async () => postTurn,
            read: async () => ({ ...postTurn, status: 'aborted' }),
        });
        await f.session.open();
        expect(await f.session.act('stop')).toBe(true);
        expect(f.transport.abort).toHaveBeenCalledWith('run-A', {
            expectedRevision: 3, mutationId: expect.any(String), cancelPostTurn: true,
        });
        expect(f.view.onSnapshot.mock.calls.every(([, options]) => options.renderMessage === false)).toBe(true);
        f.session.detach();

        const rebuild = { ...committed(), mode: 'rebuild', jobs: [{ id: 'tracker', kind: 'state-tracker', required: true, status: 'running' }] };
        const r = fixture({
            discover: async () => rebuild,
            read: async () => ({ ...rebuild, status: 'aborted' }),
        });
        await r.session.open();
        expect(await r.session.act('stop')).toBe(true);
        expect(r.transport.abort).toHaveBeenCalledWith('run-A', {
            expectedRevision: 3, mutationId: expect.any(String),
        });
        expect(r.view.onSnapshot.mock.calls.every(([, options]) => options.renderMessage === false)).toBe(true);
        r.session.detach();
    });

    test('manual tasks are not presented as Narrator replies even when bound to a selected variant', () => {
        const run = { ...committed(), mode: 'manual', jobs: [
            { id: 'tracker', kind: 'state-tracker', required: true, status: 'running' },
        ] };
        expect(describeGenerationSession({ run })).toEqual({ kind: 'idle', actions: [] });
        expect(describeGenerationSession({ run, showReplySaved: true })).toMatchObject({ text: 'State Tracker is working: 1 required jobs remain.', actions: ['stop'] });
        expect(describeGenerationSession({ run: { ...run, status: 'barrier_failed', jobs: [
            { id: 'tracker', kind: 'state-tracker', required: true, status: 'failed' },
        ] } })).toMatchObject({ text: 'Manual State Tracker work failed. Retry it or stop the remaining work.', actions: ['retry', 'stop'] });
    });

    test('Lorebook audit status identifies its own remaining jobs and failure controls', () => {
        const run = { ...committed(), mode: 'manual', agentKind: 'lorebook-agent', jobs: [
            { kind: 'lorebook-agent', required: true, status: 'succeeded' },
            { kind: 'lorebook-agent', required: true, status: 'running' },
            { kind: 'lorebook-agent', required: true, status: 'queued' },
        ] };
        expect(describeGenerationSession({ run })).toEqual({ kind: 'idle', actions: [] });
        expect(describeGenerationSession({ run, showReplySaved: true })).toMatchObject({ text: 'Lorebook Agent is working: 2 required jobs remain.', actions: ['stop'] });
        expect(describeGenerationSession({ run: { ...run, status: 'barrier_failed' } })).toMatchObject({
            text: 'Manual Lorebook Agent work failed. Retry it or stop the remaining work.', actions: ['retry', 'stop'] });
    });

    test('manual map-architect runs stay visible across preparing, queued, active, and retry states with progress banner disabled', async () => {
        expect(describeGenerationSession({ preparing: true, run: { mode: 'manual', agentKind: 'map-architect' } }))
            .toMatchObject({ kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Starting map generation…', actions: [] });
        expect(describeGenerationSession({ preparing: true, run: { mode: 'manual', agentKind: 'state-tracker' } }))
            .toEqual({ kind: 'idle', actions: [] });

        const queued = { ...committed(), mode: 'manual', agentKind: 'map-architect',
            jobs: [{ id: 'arch-1', kind: 'map-architect', required: true, status: 'queued' }] };
        expect(describeGenerationSession({ run: queued })).toMatchObject({
            kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Generating a map…',
            actions: ['stop'], stopLabel: 'Stop map generation',
        });

        const retrying = { ...committed(), mode: 'manual', agentKind: 'map-architect',
            jobs: [{ id: 'arch-1', kind: 'map-architect', required: true, status: 'waiting_retry',
                error: { message: 'Gateway timeout' } }] };
        expect(describeGenerationSession({ run: retrying })).toMatchObject({
            kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Waiting to retry map generation…',
            failures: [{ kind: 'Map Architect', message: 'Gateway timeout' }],
            actions: ['stop'], stopLabel: 'Stop map generation',
        });

        const updates = stream();
        const startGate = deferred();
        const f = fixture({ startArchitect: jest.fn(() => startGate.promise) });
        const pending = f.session.submitArchitect({ options: {} });
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Starting map generation…', actions: [],
        }), expect.objectContaining({ mode: 'manual', agentKind: 'map-architect' }));

        // Server queue ack omits agentKind and jobs; the banner must stay visible without flickering to idle.
        startGate.resolve({ ...updates, runId: 'run-A', chatId: 'A', revision: 4, mode: 'manual', status: 'streaming' });
        await tick();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Generating a map…',
            actions: ['stop'], stopLabel: 'Stop map generation',
        }), expect.objectContaining({ id: 'run-A', mode: 'manual', agentKind: 'map-architect' }));

        const topologySnapshot = { ...committed(), mode: 'manual', agentKind: 'map-architect',
            jobs: [{ id: 'arch-1', kind: 'map-architect', required: true, status: 'running', attempts: 1 }],
            activity: [{ jobId: 'arch-1', attempt: 1, source: 'map-architect', stage: 'topology' }] };
        updates.push(topologySnapshot);
        await tick();
        expect(f.view.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: 'working', icon: 'fa-screwdriver-wrench', text: 'Map Architect · Designing the map layout…',
            actions: ['stop'], stopLabel: 'Stop map generation',
        }), topologySnapshot);

        const finalized = { ...topologySnapshot, status: 'finalized',
            jobs: [{ id: 'arch-1', kind: 'map-architect', required: true, status: 'succeeded', output: { ok: true, changed: true } }] };
        updates.push(finalized);
        expect(await pending).toMatchObject({ status: 'finalized', changed: true });
        expect(f.view.onStatus).toHaveBeenLastCalledWith({ kind: 'idle', actions: [] }, finalized);
        f.session.detach();
    });

    test.each([
        'state-tracker', 'lorebook-agent', 'map-updater', 'map-evolution', 'world-progression',
    ])('non-map manual task %s stays hidden when progress banner is disabled', kind => {
        const run = { ...committed(), mode: 'manual', agentKind: kind,
            jobs: [{ id: 'job-1', kind, required: true, status: 'running' }] };
        expect(describeGenerationSession({ run })).toEqual({ kind: 'idle', actions: [] });
    });

    test.each([
        ['startTracker', 'submitTracker', 'state-tracker'],
        ['startEvolution', 'submitEvolution', 'map-evolution'],
        ['startLorebook', 'submitLorebook', 'lorebook-agent'],
        ['startUpdater', 'submitUpdater', 'map-updater'],
        ['startWorld', 'submitWorld', 'world-progression'],
        ['startArchitect', 'submitArchitect', 'map-architect'],
    ])('%s waits for all required work, never adds or redraws a Narrator message', async (startMethod, submitMethod, kind) => {
        const updates = stream();
        const manual = { ...committed(), mode: 'manual', assistantMessageId: null, assistantMessage: null,
            agentKind: kind, jobs: [{ kind, required: true, status: 'running' }] };
        const f = fixture({ [startMethod]: jest.fn(async () => ({ ...manual, runId: manual.id, ...updates })) });
        let settled = false;
        const pending = f.session[submitMethod]({ options: {} }).then(result => { settled = true; return result; });
        await tick(); updates.push(manual); await tick();
        expect(settled).toBe(false);
        expect(f.view.onQueued).not.toHaveBeenCalled();
        expect(f.view.onSnapshot).toHaveBeenLastCalledWith(manual, { renderMessage: false });
        updates.push({ ...manual, status: 'finalized', jobs: [
            { kind, required: true, status: 'succeeded', output: { changed: true } },
        ] });
        expect(await pending).toMatchObject({ status: 'finalized', changed: true,
            jobs: [{ kind, required: true, status: 'succeeded', output: { changed: true } }] });
        expect(f.view.onBusy.mock.calls.map(call => call[0])).toEqual([true, false]);
        f.session.detach();
    });
});

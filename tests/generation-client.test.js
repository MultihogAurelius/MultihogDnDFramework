import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { registerNativeSettingsFlusher } from '../public/scripts/native-settings-source.js';
import { getCompletionMediaSupport } from '../public/scripts/multihog/completion-media.js';

import {
    applyRunSnapshotToMessages,
    applyRunSnapshotToChatIdentity,
    applyCompletionPreset,
    buildGenerationProfileDraft,
    canStartServerGeneration,
    followGenerationEvents,
    isCombatMemoActive,
    isNarratorCommitted,
    isTerminalGenerationStatus,
    normalizeServerReasoningEffort,
    resolveNarratorGenerationProfile,
    resolvePreferredProfileId,
    resolveUtilityGenerationProfile,
    startServerGeneration,
    startServerTrackerTask,
    startServerEvolutionTask,
    startServerLorebookTask,
    startServerUpdaterTask,
    startServerWorldTask,
    startServerArchitectTask,
    getServerArchitectReferences,
    syncAgentGenerationProfiles,
} from '../public/scripts/generation-client.js';
import { beginChatLoad, clearChatIdentity, getChatIdentity, getChatViewSignal, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

const SERVER_PROFILES = [
    { id: 'cm-router', name: 'Router', provider: 'openrouter', revision: 2,
        config: { model: 'small/model', stream: false }, secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } } },
    { id: 'combat-fast', name: 'Fast combat', provider: 'openrouter', revision: 2,
        config: { model: 'fast/model', stream: false }, secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } } },
    { id: 'cm-1', name: 'Small model', provider: 'openrouter', revision: 2,
        config: { model: 'small/model', stream: false }, secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } } },
];

function fakeEventSource() {
    const listeners = new Map();
    const source = {
        closed: false,
        listeners,
        addEventListener(type, handler) {
            const list = listeners.get(type) || [];
            list.push(handler);
            listeners.set(type, list);
        },
        close() { this.closed = true; },
        emit(type, data, id = '') {
            for (const handler of listeners.get(type) || []) {
                handler({ data: JSON.stringify(data), lastEventId: id });
            }
        },
    };
    fakeEventSource.last = source;
    return source;
}

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

describe('browser generation subscriber', () => {
    let releaseNative;
    beforeEach(() => { releaseNative = registerNativeSettingsFlusher(async () => 1); });
    afterEach(() => {
        releaseNative();
        clearChatIdentity();
        fakeEventSource.last = null;
    });

    test('refuses to start without a loaded chat identity', async () => {
        await expect(startServerGeneration({ text: 'Hello' })).rejects.toMatchObject({ code: 'LOAD_TOKEN_REQUIRED' });
        expect(canStartServerGeneration()).toBe(false);
    });

    test('Architect references require loaded authority and send only the revisioned identity', async () => {
        const calls = [];
        const fetchImpl = async (url, options) => { calls.push({ url, body: JSON.parse(options.body) });
            return jsonResponse(200, { books: [{ id: 1, name: 'Canon' }], characters: [], issues: [] }); };
        expect(() => getServerArchitectReferences({ fetchImpl })).toThrow(expect.objectContaining({ code: 'LOAD_TOKEN_REQUIRED' }));
        expect(calls).toEqual([]);
        const identity = { state: 'loaded', chatId: 'test-chat', revision: 4, loadToken: 'load-token' };
        expect(await getServerArchitectReferences({ identity, fetchImpl })).toMatchObject({ books: [{ id: 1 }] });
        expect(calls).toEqual([{ url: '/api/generation/architect/references', body: {
            chatId: identity.chatId, expectedRevision: 4, loadToken: identity.loadToken, mutationId: expect.any(String),
        } }]);
    });

    test.each([
        ['Tracker', startServerTrackerTask, '/api/generation/tracker/start'],
        ['Evolution', startServerEvolutionTask, '/api/generation/evolution/start'],
        ['Lorebook', startServerLorebookTask, '/api/generation/lorebook/start'],
        ['Updater', startServerUpdaterTask, '/api/generation/updater/start'],
        ['Architect', startServerArchitectTask, '/api/generation/architect/start'],
        ['World', startServerWorldTask, '/api/generation/world/start'],
    ])('manual %s barrier waiting retries its own endpoint with the same identity and mutation', async (_label, startTask, endpoint) => {
        setLoadedChatIdentity({ chatId: 'chat-1', revision: 2, loadToken: 'token-2' });
        const calls = [];
        let attempt = 0;
        const queued = await startTask({ profileId: 'tracker-profile', expectedProfileRevision: 3,
            options: { mode: 'audit' }, mutationId: 'one-task', pollIntervalMs: 0, barrierPollIntervalMs: 0,
            eventSourceFactory: fakeEventSource, fetchImpl: async (url, options) => {
                calls.push({ url, body: options?.body ? JSON.parse(options.body) : null });
                if (url.includes('/jobs/status')) return jsonResponse(200, { generationReady: true });
                return ++attempt === 1 ? jsonResponse(409, { code: 'TURN_BARRIER_PENDING', error: 'Wait' })
                    : jsonResponse(202, { runId: 'manual-run', chatId: 'chat-1', revision: 2 });
            } });
        expect(calls.map(call => call.url)).toEqual([endpoint,
            '/api/multihog/jobs/status?chatId=chat-1', endpoint]);
        expect(calls[0].body).toEqual(calls[2].body);
        expect(calls[0].body).toEqual({ chatId: 'chat-1', expectedRevision: 2, loadToken: 'token-2', mutationId: 'one-task',
            profileId: 'tracker-profile', expectedProfileRevision: 3, options: { mode: 'audit' } });
        expect(queued.mode).toBe('manual'); queued.close();
    });

    test('a delayed queue acknowledgement cannot attach to a later visit of the same chat', async () => {
        const identity = { chatId: 'chat-1', revision: 2, loadToken: 'token-2' };
        setLoadedChatIdentity(identity);
        const originalSignal = getChatViewSignal();
        let acknowledge, started;
        const dispatched = new Promise(resolve => { started = resolve; });
        const pending = startServerGeneration({ text: 'Wait', signal: originalSignal,
            fetchImpl: () => new Promise(resolve => { acknowledge = resolve; started(); }),
            eventSourceFactory: () => { throw new Error('A detached viewer must not subscribe.'); } });
        await dispatched;
        beginChatLoad('B', 'chat-2');
        setLoadedChatIdentity({ chatId: 'chat-2', revision: 1, loadToken: 'token-B' });
        beginChatLoad('A', 'chat-1');
        setLoadedChatIdentity(identity);
        acknowledge(jsonResponse(202, { chatId: 'chat-1', revision: 3, loadToken: 'token-3', runId: 'old-run' }));
        const queued = await pending;
        expect(queued.runId).toBe('old-run'); // It is still durable on the server.
        expect(getChatIdentity().revision).toBe(2);
        expect((await queued.events().next()).done).toBe(true);
        expect(originalSignal.aborted).toBe(true);
        expect(getChatViewSignal().aborted).toBe(false);
    });

    test('status polling is single-flight and detachment aborts its fetch', async () => {
        let polls = 0, requestSignal, finish;
        const stream = followGenerationEvents('run', { eventSourceFactory: fakeEventSource, pollIntervalMs: 1,
            fetchImpl: (_url, options) => {
                polls++; requestSignal = options.signal;
                return new Promise(resolve => { finish = resolve; });
            } });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(polls).toBe(1);
        stream.close();
        expect(requestSignal.aborted).toBe(true);
        finish(jsonResponse(200, { status: 'streaming' }));
        expect((await stream.events().next()).done).toBe(true);
    });

    test('a fresh subscriber reconnects from its durable cursor without queuing or duplicating a turn', async () => {
        const messages = [{ message_id: 'user-1', is_user: true, mes: 'Wait.' }];
        let url;
        const options = { eventSourceFactory: value => { url = value; return fakeEventSource(); }, pollIntervalMs: 0 };
        const original = followGenerationEvents('durable-run', options);
        const oldIterator = original.events();
        fakeEventSource.last.emit('generation:snapshot', { id: 'durable-run', status: 'streaming',
            assistantMessageId: 'reply-1', draft: { payload: { mes: 'Partial.' } } }, '41');
        const first = await oldIterator.next();
        applyRunSnapshotToMessages(messages, first.value.data);
        original.close();
        await oldIterator.return();
        const resumed = followGenerationEvents('durable-run', { ...options, lastEventId: 41 });
        expect(url).toBe('/api/generation/durable-run/events?after=41');
        const consuming = (async () => {
            for await (const event of resumed.events()) applyRunSnapshotToMessages(messages, event.data);
        })();
        fakeEventSource.last.emit('generation:snapshot', { id: 'durable-run', status: 'streaming',
            assistantMessageId: 'reply-1', draft: { payload: { mes: 'Partial. Finished.' } } }, '42');
        fakeEventSource.last.emit('generation:snapshot', { id: 'durable-run', status: 'finalized',
            selectedVariantId: 'variant-1', assistantMessageId: 'reply-1', draft: null,
            assistantMessage: { payload: { mes: 'Partial. Finished.' } } }, '43');
        await consuming;
        expect(messages).toHaveLength(2);
        expect(messages.at(-1)).toMatchObject({ message_id: 'reply-1', mes: 'Partial. Finished.', extra: { streaming: false } });
        expect(fakeEventSource.last.closed).toBe(true);
    });

    test('queues a turn, updates the chat identity, and applies durable drafts before the stream ends', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return jsonResponse(202, {
                chatId: 'chat-1', revision: 3, loadToken: 'token-3', runId: 'run-1',
                userMessageId: 'user-1', assistantMessageId: 'asst-1', draftId: 'draft-1', status: 'queued',
            });
        };
        const started = await startServerGeneration({
            text: 'Enter the mine.',
            source: 'multihog:test',
            name: 'Sera',
            attachments: { files: [{ name: 'Notes', url: '/user/files/notes.txt' }] },
            profileId: 'profile-1',
            agentProfileIds: { 'state-tracker': 'tracker-profile' },
            mutationId: 'mut-1',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 0,
        });
        expect(requests[0]).toEqual({
            url: '/api/generation/start',
            body: {
                chatId: 'chat-1', expectedRevision: 2, loadToken: 'token-2', mutationId: 'mut-1',
                profileId: 'profile-1',
                agentProfileIds: { 'state-tracker': 'tracker-profile' },
                userMessage: { name: 'Sera', is_user: true, mes: 'Enter the mine.',
                    extra: { source: 'multihog:test', files: [{ name: 'Notes', url: '/user/files/notes.txt' }] } },
            },
        });
        expect(started.runId).toBe('run-1');
        expect(canStartServerGeneration()).toBe(true);

        const messages = [{ message_id: 'user-1', name: 'Sera', is_user: true, mes: 'Enter the mine.' }];
        const events = [];
        const consume = (async () => {
            for await (const event of started.events()) events.push(event);
        })();
        fakeEventSource.last.emit('generation:snapshot', {
            id: 'run-1', status: 'streaming', assistantMessageId: 'asst-1',
            draft: { id: 'draft-1', revision: 2, payload: { name: 'Narrator', mes: 'The gate ' } },
        }, '4');
        fakeEventSource.last.emit('generation:snapshot', {
            id: 'run-1', status: 'streaming', assistantMessageId: 'asst-1',
            draft: { id: 'draft-1', revision: 3, payload: { name: 'Narrator', mes: 'The gate opens.' } },
        }, '5');
        fakeEventSource.last.emit('generation:finalized', { runId: 'run-1', messageId: 'asst-1' }, '6');
        fakeEventSource.last.emit('generation:snapshot', {
            id: 'run-1', status: 'finalized', assistantMessageId: 'asst-1', selectedVariantId: 'var-1',
            draft: null,
            assistantMessage: { payload: { name: 'Narrator', mes: 'The gate opens completely.' } },
        }, '7');
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'asst-1', status: 'streaming',
            draft: { payload: { name: 'Narrator', mes: 'The gate opens.' } },
        });
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'asst-1', status: 'finalized', selectedVariantId: 'var-1', draft: null,
            assistantMessage: { payload: { name: 'Narrator', mes: 'The gate opens completely.' } },
        });
        await consume;
        expect(events.map(event => event.type)).toEqual([
            'generation:snapshot', 'generation:snapshot', 'generation:finalized', 'generation:snapshot',
        ]);
        expect(messages.at(-1)).toMatchObject({
            message_id: 'asst-1', mes: 'The gate opens completely.', extra: { streaming: false },
        });
        applyRunSnapshotToMessages(messages, { assistantMessageId: 'asst-1', status: 'failed', draft: null });
        expect(messages.at(-1).extra.streaming).toBe(false);
        expect(fakeEventSource.last.closed).toBe(true);
    });

    test('coerces non-string narrator drafts into string swipes', () => {
        const messages = [];
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'asst-1',
            status: 'streaming',
            draft: { payload: { name: 'Narrator', mes: { text: 'nope' }, extra: { streaming: true } } },
        });
        expect(messages[0]).toMatchObject({
            message_id: 'asst-1',
            mes: '',
            swipe_id: 0,
            extra: { streaming: true },
        });
        expect(messages[0].swipes).toEqual(['']);
        expect(messages[0].swipes.every(item => typeof item === 'string')).toBe(true);
    });

    test.each(['swipe', 'continue'])('queues %s without a user message and keeps the prior reply until the new variant commits', async mode => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        let requestBody;
        const started = await startServerGeneration({ mode, targetMessageId: 'asst-1',
            mutationId: 'swipe-mutation', fetchImpl: async (_url, init) => {
                requestBody = JSON.parse(init.body);
                return jsonResponse(202, { chatId: 'chat-1', revision: 3, loadToken: 'token-3',
                    runId: 'swipe-run', assistantMessageId: 'asst-1', mode });
            }, eventSourceFactory: fakeEventSource, pollIntervalMs: 0 });
        expect(requestBody).toMatchObject({ chatId: 'chat-1', mode,
            targetMessageId: 'asst-1', expectedRevision: 2 });
        expect(requestBody).not.toHaveProperty('userMessage');
        const messages = [{ message_id: 'asst-1', name: 'Narrator', mes: 'Original.',
            swipe_id: 0, swipes: ['Original.'], swipe_info: [{ extra: {} }], extra: {} }];
        applyRunSnapshotToMessages(messages, { mode, assistantMessageId: 'asst-1',
            assistantMessage: { payload: { mes: 'Original.' } },
            draft: { payload: { mes: 'New partial' } } });
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ mes: 'New partial', swipe_id: 1,
            swipes: ['Original.', 'New partial'] });
        applyRunSnapshotToMessages(messages, { mode, assistantMessageId: 'asst-1',
            assistantMessage: { payload: { mes: 'Original.' } },
            draft: { payload: { mes: 'New complete' } } });
        expect(messages[0].swipes).toEqual(['Original.', 'New complete']);
        applyRunSnapshotToMessages(messages, { mode, assistantMessageId: 'asst-1',
            selectedVariantId: 'variant-new', assistantMessage: { payload: { name: 'Narrator',
                mes: 'New complete', swipe_id: 1, swipes: ['Original.', 'New complete'],
                swipe_info: [{ extra: {} }, { extra: {} }], extra: {} } } });
        expect(messages[0]).toMatchObject({ mes: 'New complete', swipe_id: 1,
            swipes: ['Original.', 'New complete'], extra: { streaming: false } });
        started.close();
    });

    test.each(['swipe', 'continue'])('aborted %s drops draft-only swipe fields from a single committed reply', mode => {
        const original = { message_id: 'asst-1', mes: 'Original.', extra: { retained: true } };
        const messages = [structuredClone(original)];
        const run = { mode, assistantMessageId: original.message_id, assistantMessage: { payload: original } };
        applyRunSnapshotToMessages(messages, { ...run, status: 'streaming', draft: { payload: { mes: 'Discarded', extra: { draftOnly: true } } } });
        expect(messages[0].swipes).toEqual(['Original.', 'Discarded']);
        applyRunSnapshotToMessages(messages, { ...run, status: 'aborted', draft: null });
        expect(messages).toEqual([{ ...original, extra: { retained: true, streaming: false } }]);
    });

    test('a late queue acknowledgement cannot replace the identity of a newly opened chat', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'First', revision: 2, loadToken: 'first-token' });
        const started = await startServerGeneration({ text: 'Wait.', fetchImpl: async () => {
            setLoadedChatIdentity({ chatId: 'chat-2', name: 'Second', revision: 7, loadToken: 'second-token' });
            return jsonResponse(202, { chatId: 'chat-1', revision: 3, loadToken: 'first-next',
                runId: 'old-run', assistantMessageId: 'old-assistant' });
        }, eventSourceFactory: fakeEventSource, pollIntervalMs: 0 });
        expect(getChatIdentity()).toMatchObject({ chatId: 'chat-2', revision: 7, loadToken: 'second-token' });
        started.close();
    });

    test('a foreground intent cannot rebind to a revision committed during preparation', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', revision: 2, loadToken: 'token-2' });
        const identity = getChatIdentity();
        setLoadedChatIdentity({ chatId: 'chat-1', revision: 3, loadToken: 'token-3' });
        let requested = false;
        await expect(startServerGeneration({ identity, mode: 'continue', targetMessageId: 'assistant-1',
            continuationPrefix: 'The old prefix', fetchImpl: async () => { requested = true; } }))
            .rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(requested).toBe(false);
    });

    test('caller abort during queue acknowledgement cancels the acknowledged run', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', revision: 2, loadToken: 'token-2' });
        const caller = new AbortController();
        const requests = [];
        const started = await startServerGeneration({ text: 'Wait.', callerSignal: caller.signal,
            eventSourceFactory: fakeEventSource, pollIntervalMs: 0, fetchImpl: async (url, init) => {
                requests.push([url, init]);
                if (url.endsWith('/start')) {
                    caller.abort();
                    return jsonResponse(202, { chatId: 'chat-1', revision: 3, runId: 'own-run', loadToken: 'token-3' });
                }
                return jsonResponse(200, { chatRevision: 3, status: 'streaming' });
            } });
        await new Promise(resolve => setImmediate(resolve));
        const [, abort] = requests.find(([url]) => url === '/api/generation/own-run/abort');
        expect(JSON.parse(abort.body)).toMatchObject({ expectedRevision: 3 });
        started.close();
    });

    test('adopts the authoritative chat revision committed by Narrator finalization', () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        applyRunSnapshotToChatIdentity({
            chatId: 'chat-1', chatRevision: 3, loadToken: 'token-3', status: 'streaming',
        });
        expect(getChatIdentity()).toMatchObject({
            chatId: 'chat-1', revision: 3, loadToken: 'token-3', state: 'loaded',
        });
    });

    test('leaves a committed failed turn barrier for explicit recovery', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        const requests = [];
        const fetchImpl = async (url) => {
            requests.push(url);
            if (url === '/api/generation/start') {
                return jsonResponse(409, {
                    error: 'Required post-turn work failed.',
                    code: 'TURN_BARRIER_FAILED',
                    details: { jobs: [{ id: 'job-1', runId: 'run-old', kind: 'state-tracker' }] },
                });
            }
            return jsonResponse(500, { error: `unexpected ${url}` });
        };
        await expect(startServerGeneration({
            text: 'Keep walking.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 0,
        })).rejects.toMatchObject({ code: 'TURN_BARRIER_FAILED' });
        expect(requests).toEqual(['/api/generation/start']);
    });

    test('waits on job status instead of spamming generation starts while the turn barrier is pending', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        const requests = [];
        let starts = 0;
        const fetchImpl = async (url) => {
            requests.push(url);
            if (url === '/api/generation/start') {
                starts += 1;
                if (starts === 1) {
                    return jsonResponse(409, {
                        error: 'Required post-turn work is still running.',
                        code: 'TURN_BARRIER_PENDING',
                        details: { jobs: [{ id: 'job-1', kind: 'keyword-activation', status: 'running' }] },
                    });
                }
                return jsonResponse(202, {
                    chatId: 'chat-1', revision: 3, loadToken: 'token-3', runId: 'run-new',
                    userMessageId: 'user-1', assistantMessageId: 'asst-1',
                });
            }
            if (url === '/api/multihog/jobs/status?chatId=chat-1') {
                return jsonResponse(200, requests.filter(item => item.includes('/jobs/status')).length < 2
                    ? { generationReady: false, requiredPending: 1, failed: [] }
                    : { generationReady: true, requiredPending: 0, failed: [] });
            }
            return jsonResponse(500, { error: `unexpected ${url}` });
        };
        const started = await startServerGeneration({
            text: 'Keep walking.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 0,
            barrierPollIntervalMs: 0,
        });
        expect(requests).toEqual([
            '/api/generation/start',
            '/api/multihog/jobs/status?chatId=chat-1',
            '/api/multihog/jobs/status?chatId=chat-1',
            '/api/generation/start',
        ]);
        expect(started.runId).toBe('run-new');
    });

    test('fails closed if navigation changes the immutable chat identity while waiting', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        const fetchImpl = async url => {
            if (url === '/api/generation/start') {
                setLoadedChatIdentity({ chatId: 'chat-2', name: 'Other', revision: 1, loadToken: 'token-other' });
                return jsonResponse(409, {
                    error: 'Required post-turn work is still running.',
                    code: 'TURN_BARRIER_PENDING',
                });
            }
            throw new Error(`unexpected ${url}`);
        };
        await expect(startServerGeneration({
            text: 'Keep walking.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            barrierPollIntervalMs: 0,
        })).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    });

    test('failure lifecycle events do not hide the following actionable terminal snapshot', async () => {
        const stream = followGenerationEvents('run-failed', { eventSourceFactory: fakeEventSource, pollIntervalMs: 0 });
        const collecting = (async () => { const seen = []; for await (const event of stream.events()) seen.push(event); return seen; })();
        fakeEventSource.last.emit('generation:failed', { generationId: 'run-failed', payload: { code: 'TURN_BARRIER_FAILED' } });
        fakeEventSource.last.emit('generation:snapshot', { id: 'run-failed', status: 'barrier_failed',
            jobs: [{ id: 'tracker', status: 'failed', required: true }] });
        const seen = await collecting;
        expect(seen.map(event => event.type)).toEqual(['generation:failed', 'generation:snapshot']);
        expect(seen.at(-1).data.jobs).toHaveLength(1);
        expect(fakeEventSource.last.closed).toBe(true);
    });

    test('HTTP polling delivers post-turn job progress even when the reply text is unchanged', async () => {
        const snapshots = [
            { id: 'run-4', status: 'streaming', selectedVariantId: 'v1', jobs: [{ id: 'j2', status: 'running' }] },
            { id: 'run-4', status: 'streaming', selectedVariantId: 'v1', jobs: [{ id: 'j2', status: 'running' }],
                activity: [{ sequence: 7, stage: 'updater-save' }] },
            { id: 'run-4', status: 'streaming', selectedVariantId: 'v1', jobs: [{ id: 'j2', status: 'succeeded' }] },
        ];
        let polls = 0;
        const fetchImpl = async () => jsonResponse(200, snapshots[Math.min(polls++, snapshots.length - 1)]);
        const stream = followGenerationEvents('run-4', { eventSourceFactory: fakeEventSource, fetchImpl, pollIntervalMs: 5 });
        const iterator = stream.events();
        const first = await iterator.next();
        const phase = await iterator.next();
        const finished = await iterator.next();
        await iterator.return();
        expect(first.value.data.jobs[0].status).toBe('running');
        expect(phase.value.data.activity[0].stage).toBe('updater-save');
        expect(finished.value.data.jobs[0].status).toBe('succeeded');
    });

    test('treats a selected variant as a committed reply unless the run failed or aborted', () => {
        expect(isNarratorCommitted({ status: 'streaming', selectedVariantId: 'v1' })).toBe(true);
        expect(isNarratorCommitted({ status: 'barrier_failed', selectedVariantId: 'v1' })).toBe(true);
        expect(isNarratorCommitted({ status: 'streaming', selectedVariantId: null })).toBe(false);
        expect(isNarratorCommitted({ status: 'aborted', selectedVariantId: 'v1' })).toBe(false);
    });

    test('never implicitly selects an unrelated saved profile and recognizes terminal statuses', async () => {
        const fetchImpl = async () => jsonResponse(200, { profiles: [{ id: 'p1', name: 'Narrator' }] });
        await expect(resolvePreferredProfileId({ fetchImpl })).resolves.toBeNull();
        expect(isTerminalGenerationStatus('barrier_failed')).toBe(true);
        expect(isTerminalGenerationStatus('streaming')).toBe(false);
    });

    test('snapshots an OpenAI-compatible connection as secret refs only', () => {
        expect(buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSettings: {
                chat_completion_source: 'openrouter',
                openai_model: 'ignored',
                temp_openai: 0.7,
                openai_max_tokens: 800,
            },
            model: 'test/model',
        })).toEqual({
            id: 'st-connection',
            name: 'SillyTavern connection',
            provider: 'openrouter',
            config: { model: 'test/model', stream: true, temperature: 0.7, max_tokens: 800 },
            secretRefs: { apiKey: 'api_key_openrouter' },
        });
        expect(buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSettings: { chat_completion_source: 'claude', claude_model: 'claude-sonnet' },
            model: 'claude-sonnet',
        })).toBeNull();
        expect(buildGenerationProfileDraft({ mainApi: 'textgenerationwebui', model: 'local' })).toBeNull();
    });

    test('captures supported attachment types even when an older preset disabled inline media', () => {
        const preset = { chat_completion_source: 'openrouter', openrouter_model: 'test/model', media_inlining: false };
        const mediaCapabilities = getCompletionMediaSupport('openrouter', 'test/model', {
            architecture: { input_modalities: ['text', 'image', 'audio', 'video'] },
        });
        expect(buildGenerationProfileDraft({
            oai_settings: preset, mediaCapabilities,
        }).config).toMatchObject({ inlineImages: true, inlineAudio: true, inlineVideo: true });
        expect(buildGenerationProfileDraft({ oai_settings: preset }).config).toEqual({ model: 'test/model', stream: true });
        expect(buildGenerationProfileDraft({
            oai_settings: { chat_completion_source: 'openai', openai_model: 'gpt-4.1-mini', media_inlining: false },
        }).config).toMatchObject({ inlineImages: true });
        expect(buildGenerationProfileDraft({
            oai_settings: { chat_completion_source: 'openai', openai_model: 'o3-mini', media_inlining: true },
        }).config).toEqual({ model: 'o3-mini', stream: true });
    });

    test.each([
        ['http://localhost:1234/v1', undefined, 'http://localhost:1234/v1/chat/completions'],
        ['http://localhost:1234/v1/?tenant=test', undefined, 'http://localhost:1234/v1/chat/completions?tenant=test'],
        ['http://localhost:1234/v1/chat/completions', undefined, 'http://localhost:1234/v1/chat/completions'],
        ['http://localhost:1234/v1', 'http://localhost:1234/generate', 'http://localhost:1234/generate'],
    ])('captures a native Custom API base or explicit endpoint (%s, %s)', (customUrl, endpoint, expected) => {
        expect(buildGenerationProfileDraft({
            mainApi: 'openai', endpoint,
            chatCompletionSettings: { chat_completion_source: 'custom', custom_url: customUrl, custom_model: 'fixture' },
        })).toMatchObject({ provider: 'custom', config: { endpoint: expected, model: 'fixture' },
            secretRefs: { apiKey: 'api_key_custom' } });
    });

    test('preserves the native SiliconFlow China endpoint in the captured profile', () => {
        const siliconFlow = { chat_completion_source: 'siliconflow', siliconflow_model: 'fixture' };
        expect(buildGenerationProfileDraft({ oai_settings: { ...siliconFlow, siliconflow_endpoint: 'cn' } }))
            .toMatchObject({ provider: 'siliconflow', config: { endpoint: 'https://api.siliconflow.cn/v1/chat/completions' } });
        expect(buildGenerationProfileDraft({ oai_settings: { ...siliconFlow, siliconflow_endpoint: 'global' } }).config)
            .not.toHaveProperty('endpoint');
    });

    test('creates a connection snapshot when no generation profile exists', async () => {
        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: SERVER_PROFILES });
            return jsonResponse(200, { id: 'st-connection', revision: 1 });
        };
        await expect(resolvePreferredProfileId({
            fetchImpl,
            mutationId: 'mut-profile',
            connection: {
                mainApi: 'openai',
                chatCompletionSource: 'openai',
                model: 'gpt-4.1',
            },
        })).resolves.toBe('st-connection');
        expect(requests[1]).toMatchObject({
            url: '/api/multihog/profiles/save',
            body: {
                id: 'st-connection',
                provider: 'openai',
                secretRefs: { apiKey: 'api_key_openai' },
                expectedRevision: 0,
                mutationId: 'mut-profile',
            },
        });
        expect(requests[1].body.config).not.toHaveProperty('apiKey');
        expect(requests[1].body.secretRefs.apiKey).toBe('api_key_openai');
    });

    test('snapshots assigned agent connection profiles with their presets and no secret values', async () => {
        const config = applyCompletionPreset({ model: 'small/model', stream: false }, {
            temp_openai: 0.2, openai_max_tokens: 1200, top_p_openai: 0.8, reasoning_effort: 'low',
        });
        expect(config).toEqual({ model: 'small/model', stream: false, temperature: 0.2, max_tokens: 1200,
            top_p: 0.8, reasoning: { effort: 'low', exclude: true } });

        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: SERVER_PROFILES });
            return jsonResponse(200, { ...JSON.parse(init.body), revision: 1 });
        };
        const bindings = await syncAgentGenerationProfiles({
            settings: { routerConnectionSource: 'profile', routerConnectionProfileId: 'cm-router',
                routerCompletionPresetId: 'Agent preset' },
            connectionProfiles: [{ id: 'cm-router', name: 'Router', api: 'openrouter', model: 'small/model',
                'secret-id': 'named-key' }],
            apiMap: { openrouter: { selected: 'openai', source: 'openrouter' } },
            presetsByName: { 'Agent preset': { temp_openai: 0.2 } },
            fetchImpl,
        });
        expect(bindings).toEqual({ 'lorebook-agent': 'st-agent-lorebook-agent' });
        expect(requests[1].body).toMatchObject({
            id: 'st-agent-lorebook-agent', provider: 'openrouter', expectedRevision: 0,
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });
        expect(JSON.stringify(requests[1].body)).not.toContain('sk-');
    });

    test('binds active combat to an immutable streaming Narrator profile without changing browser state', async () => {
        const requests = [];
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: SERVER_PROFILES });
            return jsonResponse(200, { ...JSON.parse(init.body), revision: 1 });
        };
        expect(isCombatMemoActive('[COMBAT]\nGoblin, HP 4\n[/COMBAT]')).toBe(true);
        expect(isCombatMemoActive('[COMBAT]END_COMBAT[/COMBAT]')).toBe(false);
        await expect(resolveNarratorGenerationProfile({
            settings: {
                enabled: true,
                paused: false,
                combatProfileAutoSwitch: true,
                combatConnectionProfileId: 'combat-fast',
                combatCompletionPresetId: 'Fast combat',
                currentMemo: '[COMBAT]\nGoblin, HP 4\n[/COMBAT]',
            },
            connectionProfiles: [{
                id: 'combat-fast', name: 'Fast combat', api: 'openrouter', model: 'fast/model',
                'secret-id': 'named-key',
            }],
            apiMap: { openrouter: { selected: 'openai', source: 'openrouter' } },
            presetsByName: { 'Fast combat': { temp_openai: 0.3, reasoning_effort: 'low' } },
            fetchImpl,
        })).resolves.toBe('st-combat-narrator');
        expect(requests.map(request => request.url)).toEqual([
            '/api/multihog/profiles',
            '/api/multihog/profiles/save',
        ]);
        expect(requests[1].body).toMatchObject({
            id: 'st-combat-narrator',
            name: 'Combat Narrator: Fast combat',
            provider: 'openrouter',
            config: { model: 'fast/model', stream: true, temperature: 0.3,
                reasoning: { effort: 'low', exclude: true } },
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });
        expect(requests.map(request => request.url)).not.toContain('/profile');
        expect(requests.map(request => request.url)).not.toContain('/preset');
    });

    test('ignores auxiliary profiles when resolving the normal Narrator connection', async () => {
        const requests = [];
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') {
                return jsonResponse(200, { profiles: [
                    { id: 'st-agent-state-tracker', name: 'Tracker', provider: 'openrouter' },
                    { id: 'st-combat-narrator', name: 'Combat', provider: 'openrouter' },
                ] });
            }
            return jsonResponse(200, { ...JSON.parse(init.body), id: 'st-connection', revision: 1 });
        };
        await expect(resolveNarratorGenerationProfile({
            settings: { enabled: true, combatProfileAutoSwitch: false },
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'normal/model' },
            fetchImpl,
        })).resolves.toBe('st-connection');
        expect(requests[1].body).toMatchObject({
            id: 'st-connection', config: { model: 'normal/model', stream: true },
        });
    });

    test('creates isolated server profiles for utility callers without exposing secrets', async () => {
        const requests = [];
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: SERVER_PROFILES });
            return jsonResponse(200, { ...JSON.parse(init.body), revision: 1 });
        };
        const profile = await resolveUtilityGenerationProfile({
            settings: { connectionSource: 'profile', connectionProfileId: 'cm-1', completionPresetId: 'Utility' },
            context: {
                extensionSettings: { connectionManager: { profiles: [{
                    id: 'cm-1', name: 'Small model', api: 'openrouter', model: 'small/model', 'secret-id': 'named-key',
                }] } },
                CONNECT_API_MAP: { openrouter: { selected: 'openai', source: 'openrouter' } },
                getPresetManager: () => ({
                    getCompletionPresetByName: name => name === 'Utility' ? {
                        temperature: 0.2, presence_penalty: 0.3, frequency_penalty: 0.4,
                        top_p: 0.8, top_k: 20, min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1,
                    } : null,
                }),
                getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            },
            profileKey: 'portrait-npc',
            fetchImpl,
        });
        expect(profile).toMatchObject({
            id: expect.stringMatching(/^st-utility-[a-f0-9]{64}$/),
            provider: 'openrouter', revision: 1,
            config: {
                model: 'small/model', temperature: 0.2, presence_penalty: 0.3, frequency_penalty: 0.4,
                top_p: 0.8, top_k: 20, min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1,
            },
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });
        expect(requests[1].url).toBe('/api/multihog/profiles/save');
        expect(JSON.stringify(requests[1].body)).not.toContain('sk-');
    });

    test('freezes native utility connection and samplers before profile discovery yields', async () => {
        const native = { chat_completion_source: 'openrouter', openrouter_model: 'original/model', temp_openai: 0.8 };
        const preset = { temp_openai: 0.2, reasoning_effort: 'auto' };
        Object.defineProperty(preset, 'prompts', { enumerable: true, get() { throw new Error('Do not copy unrelated preset payloads'); } });
        const settings = { completionPresetId: 'Original', maxTokens: 900 };
        let saved;
        await resolveUtilityGenerationProfile({ settings, context: {
            mainApi: 'openai', chatCompletionSettings: native,
            getChatCompletionModel: value => value.openrouter_model,
            getPresetManager: () => ({ getCompletionPresetByName: () => preset }),
        }, fetchImpl: async (url, init) => {
            if (url === '/api/multihog/profiles') {
                native.openrouter_model = 'new/model'; preset.temp_openai = 1.5;
                settings.maxTokens = 12; settings.connectionSource = 'profile'; settings.connectionProfileId = 'cm-1';
                return jsonResponse(200, { profiles: SERVER_PROFILES });
            }
            saved = JSON.parse(init.body); return jsonResponse(200, { ...saved, revision: 1 });
        } });
        expect(saved.config).toMatchObject({ model: 'original/model', temperature: 0.2, max_tokens: 900 });
        expect(saved.config).not.toHaveProperty('reasoning');
    });

    test.each(['narrator', 'agents'])('freezes %s selections and samplers across connection discovery', async kind => {
        const settings = { enabled: true, combatProfileAutoSwitch: true, currentMemo: '[COMBAT] Enemy [/COMBAT]',
            combatConnectionProfileId: 'combat-fast', combatCompletionPresetId: 'Original',
            routerConnectionSource: 'profile', routerConnectionProfileId: 'cm-router', routerCompletionPresetId: 'Original' };
        const presetsByName = { Original: { temp_openai: 0.2 } };
        let saved;
        const fetchImpl = async (url, init) => {
            if (url === '/api/multihog/profiles') {
                settings.combatConnectionProfileId = 'missing'; settings.routerConnectionProfileId = 'missing';
                settings.routerConnectionSource = 'default'; presetsByName.Original.temp_openai = 1.5;
                return jsonResponse(200, { profiles: SERVER_PROFILES });
            }
            saved = JSON.parse(init.body); return jsonResponse(200, { ...saved, revision: 1 });
        };
        if (kind === 'narrator') await resolveNarratorGenerationProfile({ settings, presetsByName, fetchImpl });
        else await syncAgentGenerationProfiles({ settings, presetsByName, fetchImpl });
        expect(saved.config).toMatchObject({ model: kind === 'narrator' ? 'fast/model' : 'small/model', temperature: 0.2 });
    });

    test('freezes the preferred native connection before loading saved profiles', async () => {
        const connection = { mainApi: 'openai', chatCompletionSource: 'openrouter', model: 'original/model' };
        let saved;
        await resolvePreferredProfileId({ connection, fetchImpl: async (url, init) => {
            if (url === '/api/multihog/profiles') {
                connection.model = 'new/model'; return jsonResponse(200, { profiles: [] });
            }
            saved = JSON.parse(init.body); return jsonResponse(200, { ...saved, revision: 1 });
        } });
        expect(saved.config.model).toBe('original/model');
    });

    test('normalizes SillyTavern reasoning values for server-owned agent profiles', () => {
        expect(normalizeServerReasoningEffort('auto')).toBe('');
        expect(normalizeServerReasoningEffort('min')).toBe('minimal');
        expect(normalizeServerReasoningEffort('xhigh')).toBe('xhigh');
        expect(normalizeServerReasoningEffort('unexpected')).toBe('');
        const config = applyCompletionPreset({ model: 'small/model', reasoning: { effort: 'high' } }, {
            reasoning_effort: 'auto', show_thoughts: true,
        });
        expect(config).not.toHaveProperty('reasoning');
    });

    test('a utility preset never replaces the native provider, endpoint or model', async () => {
        let saved;
        const native = { chat_completion_source: 'openrouter', openrouter_model: 'native/model', temp_openai: 0.8 };
        const context = {
            mainApi: 'openai', chatCompletionSettings: native,
            getChatCompletionModel: settings => settings.openrouter_model,
            getPresetManager: () => ({ getCompletionPresetByName: () => ({
                chat_completion_source: 'custom', custom_model: 'wrong/model', custom_url: 'https://wrong.invalid',
                openrouter_model: 'wrong/model', temp_openai: 0.1, openai_max_tokens: 12,
            }) }),
            get extensionSettings() { throw new Error('No extension authority'); },
        };
        await resolveUtilityGenerationProfile({ context, settings: { completionPresetId: 'Preset', maxTokens: 800 },
            fetchImpl: async (url, init) => {
                if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
                saved = JSON.parse(init.body); return jsonResponse(200, { ...saved, revision: 1 });
            } });
        expect(saved).toMatchObject({ provider: 'openrouter', config: { model: 'native/model', temperature: 0.1, max_tokens: 800 },
            secretRefs: { apiKey: 'api_key_openrouter' } });
        expect(saved.config).not.toHaveProperty('endpoint');
        expect(native).toEqual({ chat_completion_source: 'openrouter', openrouter_model: 'native/model', temp_openai: 0.8 });
    });

    test('default-source agents honor explicit sampler presets on a separate snapshot', async () => {
        let saved;
        const bindings = await syncAgentGenerationProfiles({
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'native/model' },
            settings: { routerCompletionPresetId: 'Agent' }, presetsByName: { Agent: { temp_openai: 0.25 } },
            fetchImpl: async (url, init) => {
                if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
                saved = JSON.parse(init.body); return jsonResponse(200, { ...saved, revision: 1 });
            },
        });
        expect(bindings).toEqual({ 'lorebook-agent': 'st-agent-lorebook-agent' });
        expect(saved).toMatchObject({ provider: 'openai', config: { model: 'native/model', temperature: 0.25 } });
    });

    test('missing saved profiles cannot be supplied by Connection Manager or replaced with the Narrator', async () => {
        const requests = [];
        await expect(resolveUtilityGenerationProfile({
            settings: { connectionSource: 'profile', connectionProfileId: 'old-cm' },
            context: { extensionSettings: { connectionManager: { profiles: [{ id: 'old-cm', model: 'legacy' }] } } },
            fetchImpl: async url => { requests.push(url); return jsonResponse(200, { profiles: SERVER_PROFILES }); },
        })).rejects.toThrow('no longer exists');
        expect(requests).toEqual(['/api/multihog/profiles']);
    });

    test('a stale automatic profile update cannot overwrite a different concurrent update', async () => {
        let writes = 0;
        const fetchImpl = async (url) => {
            if (url === '/api/multihog/profiles/save') {
                writes++; return jsonResponse(409, { code: 'REVISION_CONFLICT', error: 'Profile changed.' });
            }
            return jsonResponse(200, { profiles: [{ ...SERVER_PROFILES[0], id: 'st-agent-lorebook-agent', revision: writes ? 3 : 2 }] });
        };
        await expect(syncAgentGenerationProfiles({
            settings: { routerCompletionPresetId: 'Agent' }, presetsByName: { Agent: { temp_openai: 0.15 } },
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'native/model' }, fetchImpl,
        })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
        expect(writes).toBe(1);
    });

    test('changing utility sampler choices reuses one automatic row per caller', async () => {
        let profile;
        const writes = [];
        const fetchImpl = async (url, init) => {
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: profile ? [profile] : [] });
            const body = JSON.parse(init.body); writes.push(body);
            profile = { ...body, revision: body.expectedRevision + 1 }; return jsonResponse(200, profile);
        };
        const context = { mainApi: 'openai', chatCompletionSettings: { chat_completion_source: 'openai' },
            getChatCompletionModel: () => 'test',
            getPresetManager: () => ({ getCompletionPresetByName: name => ({ temp_openai: name === 'A' ? 0.1 : 0.5 }) }) };
        for (const preset of ['A', 'B', 'B']) await resolveUtilityGenerationProfile({
            context, settings: { completionPresetId: preset }, profileKey: 'same-caller', fetchImpl,
        });
        expect(writes).toHaveLength(2);
        expect(writes[1]).toMatchObject({ id: writes[0].id, expectedRevision: 1, config: { temperature: 0.5 } });
    });

    test('fails closed instead of silently using Narrator for unsupported legacy agent sources', async () => {
        const fetchImpl = async () => jsonResponse(200, { profiles: SERVER_PROFILES });
        await expect(syncAgentGenerationProfiles({
            settings: { mapRuntimeConnectionSource: 'ollama' },
            fetchImpl,
        })).rejects.toThrow('map-updater ollama connection is not available');
    });

    test('refreshes the connection snapshot and leaves a manual profile alone', async () => {
        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') {
                return jsonResponse(200, {
                    profiles: [{
                        id: 'st-connection', name: 'SillyTavern connection', provider: 'openai', revision: 2,
                        config: { model: 'old-model' }, secretRefs: { apiKey: 'api_key_openai' },
                    }],
                });
            }
            return jsonResponse(200, { id: 'st-connection', revision: 3 });
        };
        await expect(resolvePreferredProfileId({
            fetchImpl,
            mutationId: 'mut-refresh',
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'new-model' },
        })).resolves.toBe('st-connection');
        expect(requests[1].body).toMatchObject({
            id: 'st-connection', config: { model: 'new-model' }, expectedRevision: 2,
        });

        requests.length = 0;
        const manualFetch = async (url, init) => {
            requests.push({ url });
            if (init?.body) return jsonResponse(200, { ...JSON.parse(init.body), revision: 1 });
            return jsonResponse(200, { profiles: [{ id: 'manual', name: 'Narrator', provider: 'openrouter' }] });
        };
        await expect(resolvePreferredProfileId({
            fetchImpl: manualFetch,
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'gpt-4.1' },
        })).resolves.toBe('st-connection');
        expect(requests).toEqual([{ url: '/api/multihog/profiles' }, { url: '/api/multihog/profiles/save' }]);
    });

    test('completes from HTTP snapshots if EventSource stays silent', async () => {
        const stream = followGenerationEvents('run-poll', {
            fetchImpl: async () => jsonResponse(200, {
                id: 'run-poll', status: 'finalized', assistantMessageId: 'asst-1',
                assistantMessage: { payload: { name: 'Narrator', mes: 'From poll.' } },
            }),
            eventSourceFactory: fakeEventSource, pollIntervalMs: 20,
        });
        const seen = [];
        for await (const event of stream.events()) seen.push(event.data);
        expect(seen).toEqual([expect.objectContaining({ status: 'finalized',
            assistantMessage: { payload: { name: 'Narrator', mes: 'From poll.' } } })]);
        expect(fakeEventSource.last.closed).toBe(true);
    });

    test('followGenerationEvents closes when the subscriber stops reading', async () => {
        const stream = followGenerationEvents('run-9', { eventSourceFactory: fakeEventSource, pollIntervalMs: 0 });
        const iterator = stream.events();
        const first = iterator.next();
        fakeEventSource.last.emit('generation:snapshot', { status: 'streaming' });
        await first;
        await iterator.return();
        expect(fakeEventSource.last.closed).toBe(true);
    });

    test('buildGenerationProfileDraft and applyCompletionPreset ignore removed legacy preset fields', () => {
        const legacyRemovedFields = {
            seed: 42,
            max_context_unlocked: true,
            n: 3,
            bias_preset_selected: 'My Bias',
            bias_presets: { 'My Bias': [{ text: 'foo', value: -10 }] },
            names_behavior: 2,
            function_calling: false,
            tool_call_recurse_limit: 5,
            squash_system_messages: true,
            continue_prefill: true,
            continue_postfix: '\n',
            use_sysprompt: false,
            assistant_prefill: 'Sure:',
            assistant_impersonation_prefill: 'Me:',
            impersonation_prompt: 'Write as {{user}}',
            wi_format: '{0}',
            scenario_format: '{{scenario}}',
            personality_format: '{{personality}}',
            new_chat_prompt: '[Start]',
            new_example_chat_prompt: '[Example]',
            continue_nudge_prompt: '[Continue]',
            send_if_empty: '...',
            wrap_in_quotes: true,
        };
        const draft = buildGenerationProfileDraft({
            mainApi: 'openai',
            chatCompletionSource: 'openai',
            model: 'gpt-4o',
            chatCompletionSettings: {
                chat_completion_source: 'openai',
                openai_model: 'gpt-4o',
                temp_openai: 0.7,
                openai_max_tokens: 1024,
                top_p_openai: 0.9,
                ...legacyRemovedFields,
            },
        });
        expect(draft).not.toBeNull();
        expect(draft.config).toMatchObject({
            model: 'gpt-4o',
            temperature: 0.7,
            max_tokens: 1024,
            top_p: 0.9,
        });
        for (const removedKey of Object.keys(legacyRemovedFields)) {
            expect(draft.config).not.toHaveProperty(removedKey);
        }

        const updatedConfig = applyCompletionPreset(
            { model: 'small/model', seed: 17 },
            { temp_openai: 0.4, top_p_openai: 0.85, ...legacyRemovedFields },
        );
        expect(updatedConfig).toEqual({
            model: 'small/model',
            temperature: 0.4,
            top_p: 0.85,
        });
        expect(updatedConfig).not.toHaveProperty('seed');
        for (const removedKey of Object.keys(legacyRemovedFields)) {
            expect(updatedConfig).not.toHaveProperty(removedKey);
        }
    });
});

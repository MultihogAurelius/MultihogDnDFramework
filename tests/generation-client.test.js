import { afterEach, describe, expect, test } from '@jest/globals';

import {
    applyRunSnapshotToMessages,
    applyRunSnapshotToChatIdentity,
    buildConnectionManagerProfileDraft,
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
    runServerGenerationTurn,
    startServerGeneration,
    syncAgentGenerationProfiles,
} from '../public/scripts/generation-client.js';
import { clearChatIdentity, getChatIdentity, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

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
    afterEach(() => {
        clearChatIdentity();
        fakeEventSource.last = null;
    });

    test('refuses to start without a loaded chat identity', async () => {
        await expect(startServerGeneration({ text: 'Hello' })).rejects.toMatchObject({ code: 'LOAD_TOKEN_REQUIRED' });
        expect(canStartServerGeneration()).toBe(false);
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
                userMessage: { name: 'Sera', is_user: true, mes: 'Enter the mine.', extra: { source: 'multihog:test' } },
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

    test('queues a swipe without a user message and keeps the prior reply until the new variant commits', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        let requestBody;
        const started = await startServerGeneration({ mode: 'swipe', targetMessageId: 'asst-1',
            mutationId: 'swipe-mutation', fetchImpl: async (_url, init) => {
                requestBody = JSON.parse(init.body);
                return jsonResponse(202, { chatId: 'chat-1', revision: 3, loadToken: 'token-3',
                    runId: 'swipe-run', assistantMessageId: 'asst-1', mode: 'swipe' });
            }, eventSourceFactory: fakeEventSource, pollIntervalMs: 0 });
        expect(requestBody).toMatchObject({ chatId: 'chat-1', mode: 'swipe',
            targetMessageId: 'asst-1', expectedRevision: 2 });
        expect(requestBody).not.toHaveProperty('userMessage');
        const messages = [{ message_id: 'asst-1', name: 'Narrator', mes: 'Original.',
            swipe_id: 0, swipes: ['Original.'], swipe_info: [{ extra: {} }], extra: {} }];
        applyRunSnapshotToMessages(messages, { mode: 'swipe', assistantMessageId: 'asst-1',
            assistantMessage: { payload: { mes: 'Original.' } },
            draft: { payload: { mes: 'New partial' } } });
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ mes: 'New partial', swipe_id: 1,
            swipes: ['Original.', 'New partial'] });
        applyRunSnapshotToMessages(messages, { mode: 'swipe', assistantMessageId: 'asst-1',
            assistantMessage: { payload: { mes: 'Original.' } },
            draft: { payload: { mes: 'New complete' } } });
        expect(messages[0].swipes).toEqual(['Original.', 'New complete']);
        applyRunSnapshotToMessages(messages, { mode: 'swipe', assistantMessageId: 'asst-1',
            selectedVariantId: 'variant-new', assistantMessage: { payload: { name: 'Narrator',
                mes: 'New complete', swipe_id: 1, swipes: ['Original.', 'New complete'],
                swipe_info: [{ extra: {} }, { extra: {} }], extra: {} } } });
        expect(messages[0]).toMatchObject({ mes: 'New complete', swipe_id: 1,
            swipes: ['Original.', 'New complete'], extra: { streaming: false } });
        started.close();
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

    test('runServerGenerationTurn notifies the view and surfaces stream errors', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 1, loadToken: 'token-1' });
        const fetchImpl = async () => jsonResponse(202, {
            chatId: 'chat-1', revision: 2, loadToken: 'token-2', runId: 'run-2',
            userMessageId: 'user-2', assistantMessageId: 'asst-2',
        });
        const seen = [];
        const turn = runServerGenerationTurn({
            text: 'Look.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 0,
            view: {
                onQueued: queued => seen.push(['queued', queued.runId]),
                onDraft: draft => seen.push(['draft', draft.payload.mes]),
                onFailed: event => seen.push(['failed', event.payload?.code || event.error]),
            },
        });
        while (!fakeEventSource.last) await new Promise(resolve => setImmediate(resolve));
        fakeEventSource.last.emit('generation:snapshot', {
            status: 'streaming', draft: { payload: { mes: 'Partial.' } },
        });
        fakeEventSource.last.emit('generation:failed', { error: 'TURN_BARRIER_FAILED', payload: { code: 'TURN_BARRIER_FAILED' } });
        await turn;
        expect(seen).toEqual([
            ['queued', 'run-2'],
            ['draft', 'Partial.'],
            ['failed', 'TURN_BARRIER_FAILED'],
        ]);
    });

    test('runServerGenerationTurn reports the committed reply once while post-turn jobs continue', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 1, loadToken: 'token-1' });
        const fetchImpl = async () => jsonResponse(202, {
            chatId: 'chat-1', revision: 2, loadToken: 'token-2', runId: 'run-3',
            userMessageId: 'user-3', assistantMessageId: 'asst-3',
        });
        const seen = [];
        const turn = runServerGenerationTurn({
            text: 'Look.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 0,
            view: {
                onNarratorCommitted: run => seen.push(['committed', run.jobs[1].status]),
                onTerminal: run => seen.push(['terminal', run.status]),
            },
        });
        while (!fakeEventSource.last) await new Promise(resolve => setImmediate(resolve));
        const narrator = { id: 'j1', kind: 'narrator', status: 'succeeded' };
        fakeEventSource.last.emit('generation:snapshot', {
            status: 'streaming', draft: { payload: { mes: 'Partial.' } },
            jobs: [{ ...narrator, status: 'running' }, { id: 'j2', kind: 'state-tracker', status: 'queued' }],
        });
        fakeEventSource.last.emit('generation:snapshot', {
            status: 'streaming', selectedVariantId: 'v1',
            jobs: [narrator, { id: 'j2', kind: 'state-tracker', status: 'running' }],
        });
        fakeEventSource.last.emit('generation:snapshot', {
            status: 'streaming', selectedVariantId: 'v1',
            jobs: [narrator, { id: 'j2', kind: 'state-tracker', status: 'succeeded' }],
        });
        fakeEventSource.last.emit('generation:snapshot', {
            status: 'finalized', selectedVariantId: 'v1',
            jobs: [narrator, { id: 'j2', kind: 'state-tracker', status: 'succeeded' }],
        });
        await turn;
        expect(seen).toEqual([['committed', 'running'], ['terminal', 'finalized']]);
    });

    test('HTTP polling delivers post-turn job progress even when the reply text is unchanged', async () => {
        const snapshots = [
            { id: 'run-4', status: 'streaming', selectedVariantId: 'v1', jobs: [{ id: 'j2', status: 'running' }] },
            { id: 'run-4', status: 'streaming', selectedVariantId: 'v1', jobs: [{ id: 'j2', status: 'succeeded' }] },
        ];
        let polls = 0;
        const fetchImpl = async () => jsonResponse(200, snapshots[Math.min(polls++, snapshots.length - 1)]);
        const stream = followGenerationEvents('run-4', { eventSourceFactory: fakeEventSource, fetchImpl, pollIntervalMs: 5 });
        const iterator = stream.events();
        const first = await iterator.next();
        const second = await iterator.next();
        await iterator.return();
        expect(first.value.data.jobs[0].status).toBe('running');
        expect(second.value.data.jobs[0].status).toBe('succeeded');
    });

    test('treats a selected variant as a committed reply unless the run failed or aborted', () => {
        expect(isNarratorCommitted({ status: 'streaming', selectedVariantId: 'v1' })).toBe(true);
        expect(isNarratorCommitted({ status: 'barrier_failed', selectedVariantId: 'v1' })).toBe(true);
        expect(isNarratorCommitted({ status: 'streaming', selectedVariantId: null })).toBe(false);
        expect(isNarratorCommitted({ status: 'aborted', selectedVariantId: 'v1' })).toBe(false);
    });

    test('loads the first saved generation profile and recognizes terminal statuses', async () => {
        const fetchImpl = async () => jsonResponse(200, { profiles: [{ id: 'p1', name: 'Narrator' }] });
        await expect(resolvePreferredProfileId({ fetchImpl })).resolves.toBe('p1');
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

    test('creates a connection snapshot when no generation profile exists', async () => {
        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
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
        const draft = buildConnectionManagerProfileDraft({
            id: 'cm-router', name: 'Router', api: 'openrouter', model: 'small/model',
            preset: 'Agent preset', 'secret-id': 'named-key',
        }, { openrouter: { selected: 'openai', source: 'openrouter' } }, {
            temp_openai: 0.2, openai_max_tokens: 1200, top_p_openai: 0.8, reasoning_effort: 'low',
        });
        expect(draft).toEqual({
            name: 'Router', provider: 'openrouter',
            config: { model: 'small/model', stream: false, temperature: 0.2, max_tokens: 1200,
                top_p: 0.8, reasoning: { effort: 'low', exclude: true } },
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });

        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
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
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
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
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [] });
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
                    getCompletionPresetByName: name => name === 'Utility' ? { temp_openai: 0.2 } : null,
                }),
                getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            },
            profileKey: 'portrait-npc',
            fetchImpl,
        });
        expect(profile).toMatchObject({
            id: expect.stringMatching(/^st-utility-[a-f0-9]{8}$/),
            provider: 'openrouter', revision: 1,
            config: { model: 'small/model', temperature: 0.2 },
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });
        expect(requests[1].url).toBe('/api/multihog/profiles/save');
        expect(JSON.stringify(requests[1].body)).not.toContain('sk-');
    });

    test('normalizes SillyTavern reasoning values for server-owned agent profiles', () => {
        expect(normalizeServerReasoningEffort('auto')).toBe('');
        expect(normalizeServerReasoningEffort('min')).toBe('minimal');
        expect(normalizeServerReasoningEffort('xhigh')).toBe('xhigh');
        expect(normalizeServerReasoningEffort('unexpected')).toBe('');
        const draft = buildConnectionManagerProfileDraft({
            name: 'Router', api: 'openrouter', model: 'small/model',
        }, { openrouter: { selected: 'openai', source: 'openrouter' } }, {
            reasoning_effort: 'auto', show_thoughts: true,
        });
        expect(draft.config).not.toHaveProperty('reasoning');
    });

    test('fails closed instead of silently using Narrator for unsupported legacy agent sources', async () => {
        const fetchImpl = async () => jsonResponse(200, { profiles: [] });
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
        const manualFetch = async (url) => {
            requests.push({ url });
            return jsonResponse(200, { profiles: [{ id: 'manual', name: 'Narrator', provider: 'openrouter' }] });
        };
        await expect(resolvePreferredProfileId({
            fetchImpl: manualFetch,
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'gpt-4.1' },
        })).resolves.toBe('manual');
        expect(requests).toEqual([{ url: '/api/multihog/profiles' }]);
    });

    test('completes a turn from HTTP snapshots if EventSource stays silent', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 1, loadToken: 'token-1' });
        const fetchImpl = async (url) => {
            if (url === '/api/generation/start') {
                return jsonResponse(202, {
                    chatId: 'chat-1', revision: 2, loadToken: 'token-2', runId: 'run-poll',
                    userMessageId: 'user-1', assistantMessageId: 'asst-1', status: 'queued',
                });
            }
            if (url === '/api/generation/run-poll') {
                return jsonResponse(200, {
                    id: 'run-poll', status: 'finalized', assistantMessageId: 'asst-1',
                    draft: { payload: { name: 'Narrator', mes: 'From poll.' } },
                });
            }
            return jsonResponse(500, { error: `unexpected ${url}` });
        };
        const seen = [];
        await runServerGenerationTurn({
            text: 'Look.',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
            pollIntervalMs: 20,
            view: {
                onSnapshot: run => seen.push(run.status),
                onTerminal: run => seen.push(['terminal', run.draft.payload.mes]),
            },
        });
        expect(seen).toContain('finalized');
        expect(seen).toContainEqual(['terminal', 'From poll.']);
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
});

import { afterEach, describe, expect, test } from '@jest/globals';

import {
    applyRunSnapshotToMessages,
    canStartServerGeneration,
    followGenerationEvents,
    isTerminalGenerationStatus,
    resolvePreferredProfileId,
    runServerGenerationTurn,
    startServerGeneration,
} from '../public/scripts/generation-client.js';
import { clearChatIdentity, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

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
            mutationId: 'mut-1',
            fetchImpl,
            eventSourceFactory: fakeEventSource,
        });
        expect(requests[0]).toEqual({
            url: '/api/generation/start',
            body: {
                chatId: 'chat-1', expectedRevision: 2, loadToken: 'token-2', mutationId: 'mut-1',
                profileId: 'profile-1',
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
        }, '7');
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'asst-1', status: 'streaming',
            draft: { payload: { name: 'Narrator', mes: 'The gate opens.' } },
        });
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'asst-1', status: 'finalized', selectedVariantId: 'var-1', draft: null,
        });
        await consume;
        expect(events.map(event => event.type)).toEqual([
            'generation:snapshot', 'generation:snapshot', 'generation:finalized', 'generation:snapshot',
        ]);
        expect(messages.at(-1)).toMatchObject({
            message_id: 'asst-1', mes: 'The gate opens.', extra: { streaming: false },
        });
        expect(fakeEventSource.last.closed).toBe(true);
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

    test('loads the first saved generation profile and recognizes terminal statuses', async () => {
        const fetchImpl = async () => jsonResponse(200, { profiles: [{ id: 'p1', name: 'Narrator' }] });
        await expect(resolvePreferredProfileId({ fetchImpl })).resolves.toBe('p1');
        expect(isTerminalGenerationStatus('barrier_failed')).toBe(true);
        expect(isTerminalGenerationStatus('streaming')).toBe(false);
    });

    test('followGenerationEvents closes when the subscriber stops reading', async () => {
        const stream = followGenerationEvents('run-9', { eventSourceFactory: fakeEventSource });
        const iterator = stream.events();
        const first = iterator.next();
        fakeEventSource.last.emit('generation:snapshot', { status: 'streaming' });
        await first;
        await iterator.return();
        expect(fakeEventSource.last.closed).toBe(true);
    });
});

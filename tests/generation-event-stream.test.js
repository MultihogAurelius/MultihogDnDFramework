import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';

import {
    collectGenerationEventBatch,
    isTerminalGenerationStatus,
    publicGenerationRun,
    streamGenerationEvents,
} from '../src/multihog/generation-event-stream.js';

function repository(statuses = ['queued']) {
    let read = 0;
    return {
        getGenerationRun: () => ({ id: 'run-1', chatId: 'chat-1', status: statuses[Math.min(read++, statuses.length - 1)] }),
        listEvents: ({ after }) => after < 4 ? [
            { sequence: 3, type: 'other', generationId: 'run-2', payload: {} },
            { sequence: 4, type: 'generation:queued', generationId: 'run-1', payload: {} },
            { sequence: 5, type: 'other', generationId: 'run-3', payload: {} },
        ] : [],
    };
}

function responseRecorder() {
    return {
        headers: {}, body: '', ended: false, flushed: 0,
        status() { return this; },
        setHeader(name, value) { this.headers[name] = value; },
        flushHeaders() {},
        flush() { this.flushed += 1; },
        write(value) { this.body += value; },
        end() { this.ended = true; },
    };
}

describe('durable generation event streams', () => {
    test('publishes Continue mode so reattached clients render it as a variant', () => {
        expect(publicGenerationRun({ id: 'continue', mode: 'continue', promptSnapshot: { continuationPrefix: 'private' } }))
            .toMatchObject({ id: 'continue', mode: 'continue' });
        expect(publicGenerationRun({ mode: 'continue' })).not.toHaveProperty('promptSnapshot');
    });

    test('publishes the rebuild mode without its frozen profile or prompt payload', () => {
        const publicRun = publicGenerationRun({ id: 'rebuild', mode: 'rebuild', promptSnapshot: { mode: 'rebuild', private: 'hidden' } });
        expect(publicRun.mode).toBe('rebuild');
        expect(publicRun).not.toHaveProperty('promptSnapshot');
        expect(publicGenerationRun({ mode: 'unrecognized' })).not.toHaveProperty('mode');
    });
    test('filters lifecycle rows to one run and advances its durable cursor', () => {
        const batch = collectGenerationEventBatch(repository(), 'run-1', 0);
        expect(batch.events.map(event => event.sequence)).toEqual([4]);
        expect(batch.cursor).toBe(5);
        expect(batch.terminal).toBe(false);
    });

    test.each(['finalized', 'failed', 'aborted', 'barrier_failed'])('recognizes %s as terminal', status => {
        expect(isTerminalGenerationStatus(status)).toBe(true);
    });

    test('omits secret-bearing profile fields from public run snapshots', () => {
        expect(publicGenerationRun({
            id: 'run-1',
            chatId: 'chat-1',
            status: 'streaming',
            updatedAt: 42,
            assistantMessageId: 'asst-1',
            promptSnapshot: { messages: [{ role: 'system', content: 'secret prompt' }] },
            profile: {
                id: 'p1',
                provider: 'openrouter',
                config: { model: 'test/model', apiKey: 'sk-live' },
                secretRefs: { apiKey: 'api_key_openrouter' },
            },
            draft: { payload: { mes: '' } },
        }, { revision: 4, loadToken: 'token-4' })).toEqual({
            id: 'run-1',
            chatId: 'chat-1',
            chatRevision: 4,
            loadToken: 'token-4',
            status: 'streaming',
            updatedAt: 42,
            userMessageId: undefined,
            assistantMessageId: 'asst-1',
            selectedVariantId: undefined,
            draftId: undefined,
            draft: { payload: { mes: '' } },
            assistantMessage: null,
            error: null,
            jobs: [],
            inputRevisions: {},
            providerAccounting: [],
            profile: { id: 'p1', provider: 'openrouter', config: { model: 'test/model' } },
        });
    });

    test('replays from Last-Event-ID and closes only after a terminal snapshot', () => {
        jest.useFakeTimers();
        const request = new EventEmitter();
        request.query = {};
        request.get = name => name === 'Last-Event-ID' ? '3' : '';
        const response = responseRecorder();
        streamGenerationEvents(request, response, repository(['queued', 'finalized']), 'run-1', {
            pollIntervalMs: 50, heartbeatMs: 1_000,
        });
        expect(response.body).toContain('id: 4');
        expect(response.flushed).toBeGreaterThan(0);
        expect(response.ended).toBe(false);
        jest.advanceTimersByTime(50);
        expect(response.body).toContain('"status":"finalized"');
        expect(response.ended).toBe(true);
        jest.useRealTimers();
    });

    test('publishes frozen prompt counts without leaking the snapshot or arbitrary ledger fields', () => {
        const result = publicGenerationRun({
            promptSnapshot: {
                managedMain: 'Private campaign prompt',
                accounting: { version: 1, tokenizer: 'cl100k_base', accuracy: 'reference-text-only',
                    contributions: [{ kind: 'managed-main', index: 0, utf16Units: 23, utf8Bytes: 23, textTokens: 5,
                        content: 'sk-hidden' }], messageTextTokens: 10, messageUtf8Bytes: 40, contributionTextTokens: 5 },
            },
        });
        expect(result.promptAccounting.messageTextTokens).toBe(10);
        expect(result.promptAccounting.contributions[0].kind).toBe('managed-main');
        expect(JSON.stringify(result)).not.toContain('Private campaign prompt');
        expect(JSON.stringify(result)).not.toContain('sk-hidden');
    });

    test('stops polling when the subscriber disconnects', () => {
        jest.useFakeTimers();
        const source = repository(['queued']);
        const getRun = jest.spyOn(source, 'getGenerationRun');
        const request = new EventEmitter();
        request.query = {};
        request.get = () => '';
        const response = responseRecorder();
        streamGenerationEvents(request, response, source, 'run-1', { pollIntervalMs: 50, heartbeatMs: 1_000 });
        request.emit('close');
        jest.advanceTimersByTime(500);
        expect(getRun).toHaveBeenCalledTimes(1);
        expect(response.ended).toBe(false);
        jest.useRealTimers();
    });

    test('publishes live text before the next durable poll and stops previews on disconnect', () => {
        jest.useFakeTimers();
        const source = repository(['queued']);
        const getRun = jest.spyOn(source, 'getGenerationRun');
        const request = new EventEmitter();
        const response = responseRecorder();
        let draft;
        streamGenerationEvents(request, response, source, 'run-1', { readPreview: () => draft });
        draft = { revision: 1, payload: { mes: 'Live text' } };
        jest.advanceTimersByTime(33);
        expect(response.body).toContain('event: generation:preview\ndata: {"revision":1,"payload":{"mes":"Live text"}}');
        expect(getRun).toHaveBeenCalledTimes(1);
        const body = response.body;
        jest.advanceTimersByTime(99);
        expect(response.body).toBe(body);
        request.emit('close');
        draft = { revision: 1, payload: { mes: 'After disconnect' } };
        jest.advanceTimersByTime(500);
        expect(response.body).toBe(body);
        jest.useRealTimers();
    });
});

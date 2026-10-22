import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerNativeSettingsFlusher } from '../../../native-settings-source.js';
let releaseNative;
beforeEach(() => { releaseNative = registerNativeSettingsFlusher(async () => 1); });
afterEach(() => releaseNative());

import { applyRunSnapshotToMessages, startServerGeneration } from '../../../generation-client.js';
import { clearChatIdentity, setLoadedChatIdentity } from '../../../chat-state-client.js';

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

function inertEventSource() {
    return {
        addEventListener() {},
        close() {},
    };
}

describe('turn-barrier generation wait', () => {
    afterEach(() => clearChatIdentity());

    it('polls job status and retries the idempotent start once agents finish', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 2, loadToken: 'token-2' });
        const requests = [];
        let starts = 0;
        let statusReads = 0;
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/generation/start') {
                starts += 1;
                if (starts === 1) {
                    return jsonResponse(409, {
                        error: 'Required post-turn work is still running.',
                        code: 'TURN_BARRIER_PENDING',
                    });
                }
                return jsonResponse(202, {
                    chatId: 'chat-1', revision: 3, loadToken: 'token-3', runId: 'run-new',
                    userMessageId: 'user-1', assistantMessageId: 'assistant-1',
                });
            }
            if (url === '/api/multihog/jobs/status?chatId=chat-1') {
                statusReads += 1;
                return jsonResponse(200, statusReads === 1
                    ? { generationReady: false, requiredPending: 1, failed: [] }
                    : { generationReady: true, requiredPending: 0, failed: [] });
            }
            throw new Error(`Unexpected request: ${url}`);
        };

        const started = await startServerGeneration({
            text: 'Continue.',
            mutationId: 'same-mutation',
            fetchImpl,
            eventSourceFactory: inertEventSource,
            pollIntervalMs: 0,
            barrierPollIntervalMs: 0,
        });
        started.close();

        expect(requests.map(request => request.url)).toEqual([
            '/api/generation/start',
            '/api/multihog/jobs/status?chatId=chat-1',
            '/api/multihog/jobs/status?chatId=chat-1',
            '/api/generation/start',
        ]);
        expect(requests.filter(request => request.url === '/api/generation/start')
            .map(request => request.body.mutationId)).toEqual(['same-mutation', 'same-mutation']);
    });

    it('replaces the last partial draft with the canonical finalized message', () => {
        const messages = [{
            message_id: 'assistant-1', name: 'Narrator', is_user: false,
            mes: 'The laborer says, "When that one', extra: { streaming: true },
        }];
        applyRunSnapshotToMessages(messages, {
            assistantMessageId: 'assistant-1',
            selectedVariantId: 'variant-1',
            status: 'streaming',
            draft: null,
            assistantMessage: {
                payload: {
                    name: 'Narrator',
                    is_user: false,
                    mes: 'The laborer finishes his warning, and the complete reply survives finalization.',
                    extra: {},
                },
            },
        });

        expect(messages[0].mes).toBe('The laborer finishes his warning, and the complete reply survives finalization.');
        expect(messages[0].extra.streaming).toBe(false);
    });
});

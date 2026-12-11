import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { registerNativeSettingsFlusher } from '../public/scripts/native-settings-source.js';

import { clearChatIdentity, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';
import { runUtilityGeneration, startUtilityGeneration } from '../public/scripts/multihog/utility-generation-client.js';
import { registerCsrfTokenSource } from '../public/scripts/multihog/api-fetch.js';

registerCsrfTokenSource(() => ({ 'X-CSRF-Token': 'test-token' }));

function response(status, body) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('utility generation browser client', () => {
    let releaseNative;
    beforeEach(() => { releaseNative = registerNativeSettingsFlusher(async () => 1); });
    afterEach(() => { releaseNative(); clearChatIdentity(); });

    test('cancellation during queue acknowledgement still cancels the acknowledged server job', async () => {
        const controller = new AbortController(), urls = [];
        await expect(runUtilityGeneration({ callerId: 'theme-wizard', purpose: 'Theme Wizard',
            profileId: 'profile-1', expectedProfileRevision: 1, signal: controller.signal,
            fetchImpl: async url => {
                urls.push(url);
                if (url.endsWith('/start')) { controller.abort(); return response(202, { runId: 'late-run' }); }
                return response(200, { status: 'cancelled' });
            } })).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
        expect(urls).toContain('/api/multihog/utility/late-run/abort');
    });

    test('forwards Companion component revision without sending a client prompt', async () => {
        let body;
        await startUtilityGeneration({ callerId: 'companion-turn', purpose: 'Adventure Companion', scope: 'campaign',
            chatId: 'chat-1', expectedChatRevision: 7, profileId: 'profile-1', expectedProfileRevision: 3,
            expectedGlobalRevision: 2, expectedCampaignRevision: 4, expectedTrackerRevision: 6, expectedCompanionRevision: 9,
            intent: { kind: 'companion-turn', text: 'Hello.' }, mutationId: 'companion-1',
            fetchImpl: async (_url, init) => { body = JSON.parse(init.body); return response(202, { runId: 'run-1' }); } });
        expect(body.expectedCompanionRevision).toBe(9);
        expect(body.messages).toBeUndefined();
        expect(body.tools).toEqual([]);
        expect(body.policy).toEqual({});
    });

    test('binds campaign requests to the loaded immutable chat revision', async () => {
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 7, loadToken: 'token' });
        let body;
        const result = await startUtilityGeneration({
            callerId: 'portrait-npc', purpose: 'NPC portrait prompt', scope: 'campaign',
            profileId: 'profile-1', expectedProfileRevision: 3,
            messages: [{ role: 'user', content: 'Describe Sera.' }], mutationId: 'utility-1',
            fetchImpl: async (_url, init) => {
                body = JSON.parse(init.body);
                return response(202, { runId: 'run-1', status: 'queued' });
            },
        });
        expect(result.runId).toBe('run-1');
        expect(body).toMatchObject({ chatId: 'chat-1', expectedChatRevision: 7,
            profileId: 'profile-1', expectedProfileRevision: 3 });
    });

    test('polls until the durable result succeeds', async () => {
        let polls = 0;
        const fetchImpl = async (url) => {
            if (url === '/api/multihog/utility/start') return response(202, { runId: 'run-2', status: 'queued' });
            polls += 1;
            return response(200, polls === 1
                ? { id: 'run-2', status: 'running' }
                : { id: 'run-2', status: 'succeeded', output: { content: 'Done.' } });
        };
        const run = await runUtilityGeneration({
            callerId: 'theme-wizard', purpose: 'Theme wizard', scope: 'global',
            profileId: 'profile-1', expectedProfileRevision: 1,
            messages: [{ role: 'user', content: 'Make a theme.' }],
            fetchImpl, pollIntervalMs: 25,
        });
        expect(run.output.content).toBe('Done.');
        expect(polls).toBe(2);
    });
});


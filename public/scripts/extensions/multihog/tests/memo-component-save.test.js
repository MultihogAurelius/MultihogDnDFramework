import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import {
    getRuntimeSettings,
    initializeSqliteStateStore,
    saveCampaignFields,
    saveMemoDocument,
} from '../src/state/sqlite-state-store.js';

describe('tracker-only memo persistence', () => {
    let requests;

    beforeEach(() => {
        requests = [];
        vi.spyOn(appStateClient, 'beginWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'finishWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'failWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'markMultihogLoaded').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(() => () => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            requests.push({ url, body });
            if (url === '/api/multihog/bootstrap') {
                return new Response(JSON.stringify({
                    global: { revision: 0, value: {} },
                    campaign: {
                        tracker: { revision: 3, value: { currentMemo: 'Before' } },
                        scheduler: { revision: 7, value: { routerLastRunAt: 10, routerLastRunChatLength: 2 } },
                    },
                    history: {}, summary: { campaignCount: 1 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url === '/api/multihog/campaign/commit') {
                if (body.component === 'scheduler') {
                    return new Response(JSON.stringify({
                        revision: 8,
                        value: body.operations[0]?.type === 'delete'
                            ? { routerLastRunChatLength: 2 }
                            : { routerLastRunAt: 20, routerLastRunChatLength: 2 },
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return new Response(JSON.stringify({
                    revision: 4, value: { currentMemo: 'After' },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url === '/api/worldinfo/history/list') {
                return new Response(JSON.stringify({ scopeState: { revision: 0, value: {} } }), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('writes only currentMemo to the tracker component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await saveMemoDocument('After', 0);
        expect(requests.at(-1)).toEqual({
            url: '/api/multihog/campaign/commit',
            body: {
                chatId: 'chat-uuid', component: 'tracker', expectedRevision: 3,
                mutationId: expect.any(String),
                operations: [{ type: 'set', path: 'currentMemo', value: 'After' }],
            },
        });
    });

    it('does not create a revision when the memo already matches SQLite', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await saveMemoDocument('Before', 0);
        expect(requests.filter(request => request.url.endsWith('/commit'))).toEqual([]);
    });

    it('writes a scheduler watermark without serializing any other component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().routerLastRunAt = 20;
        await saveCampaignFields('routerLastRunAt');
        expect(requests.at(-1)).toEqual({
            url: '/api/multihog/campaign/commit',
            body: {
                chatId: 'chat-uuid', component: 'scheduler', expectedRevision: 7,
                mutationId: expect.any(String),
                operations: [{ type: 'set', path: 'routerLastRunAt', value: 20 }],
            },
        });
    });

    it('writes relationship values and their bounded log through only the tracker component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().npcRelationshipValues = { 'NPC:4': { friendship: 3, affection: 0 } };
        getRuntimeSettings().npcRelationshipLog = { 'NPC:4': [{ delta: 3 }] };
        await saveCampaignFields(['npcRelationshipValues', 'npcRelationshipLog']);
        expect(requests.at(-1)).toEqual({
            url: '/api/multihog/campaign/commit',
            body: {
                chatId: 'chat-uuid', component: 'tracker', expectedRevision: 3,
                mutationId: expect.any(String),
                operations: [
                    { type: 'set', path: 'npcRelationshipValues', value: { 'NPC:4': { friendship: 3, affection: 0 } } },
                    { type: 'set', path: 'npcRelationshipLog', value: { 'NPC:4': [{ delta: 3 }] } },
                ],
            },
        });
    });

    it('rejects fields that have no campaign authority', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        expect(() => saveCampaignFields('debugMode')).toThrow('No campaign component owns debugMode.');
    });

    it('rejects a field write captured for a different campaign', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await expect(saveCampaignFields('routerLastRunAt', { chatId: 'other-chat' }))
            .rejects.toThrow('The campaign changed before its component write was captured.');
    });

    it('deletes a stored override when a field returns to its factory default', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().routerLastRunAt = 0;
        await saveCampaignFields('routerLastRunAt');
        expect(requests.at(-1).body).toMatchObject({
            chatId: 'chat-uuid', component: 'scheduler', expectedRevision: 7,
            operations: [{ type: 'delete', path: 'routerLastRunAt' }],
        });
    });
});

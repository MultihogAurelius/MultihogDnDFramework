import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, saveMemoDocument } from '../src/state/sqlite-state-store.js';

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
                    campaign: { tracker: { revision: 3, value: { currentMemo: 'Before' } } },
                    history: {}, summary: { campaignCount: 1 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url === '/api/multihog/campaign/commit') {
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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { ensureDatabaseCampaignLoaded, getRuntimeSettings, initializeSqliteStateStore,
    refreshTrackerHistory, restoreTrackerHistory, saveMemoDocument } from '../src/state/sqlite-state-store.js';

const json = (value, status = 200) => new Response(JSON.stringify(value), { status,
    headers: { 'Content-Type': 'application/json' } });

describe('database-owned Tracker history', () => {
    let requests;
    let revision;
    let failRestore;
    beforeEach(async () => {
        requests = []; revision = 3; failRestore = false;
        for (const method of ['beginWrite', 'finishWrite', 'failWrite', 'markMultihogLoaded']) {
            vi.spyOn(appStateClient, method).mockImplementation(() => {});
        }
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(() => () => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            requests.push({ url, body });
            if (url === '/api/multihog/bootstrap') return json({ global: { revision: 0, value: {} },
                campaign: { tracker: { revision, value: { currentMemo: 'Live' } } },
                history: { memoHistory: [], dungeonMapHistory: [], historyIndex: -1 }, summary: {} });
            if (url === '/api/worldinfo/history/list') return json({ scopeState: { revision: 0, value: {} } });
            if (url === '/api/multihog/tracker/history/list') return json({ chatId: body.chatId, revision,
                token: 'inspected-history-token', redoCount: 0,
                history: { memoHistory: ['Prior'], dungeonMapHistory: [{ maps: [] }], historyIndex: -1 } });
            if (url === '/api/multihog/tracker/history/undo') {
                if (failRestore) return json({ error: 'Maps changed', code: 'HISTORY_CONFLICT' }, 409);
                return json({ chatId: body.chatId, revision: ++revision, value: { currentMemo: 'Prior', historyIndex: -1 } });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
        await initializeSqliteStateStore({ chatId: 'chat-a' });
    });
    afterEach(() => vi.restoreAllMocks());

    it('loads only a read-only history view and restores with the inspected token and revision', async () => {
        await refreshTrackerHistory();
        expect(getRuntimeSettings().currentMemo).toBe('Live');
        expect(getRuntimeSettings().memoHistory).toEqual(['Prior']);
        expect(requests.filter(request => request.url.includes('/commit'))).toHaveLength(0);
        expect(await restoreTrackerHistory(0)).toBe(true);
        expect(getRuntimeSettings().currentMemo).toBe('Prior');
        expect(requests.find(request => request.url.endsWith('/undo')).body).toMatchObject({
            chatId: 'chat-a', expectedRevision: 3, token: 'inspected-history-token', index: 0, mutationId: expect.any(String),
        });
    });

    it('does not change the live memo or map view when restoration conflicts', async () => {
        await refreshTrackerHistory();
        failRestore = true;
        await expect(restoreTrackerHistory(0)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(getRuntimeSettings().currentMemo).toBe('Live');
        expect(getRuntimeSettings().memoHistory).toEqual(['Prior']);
    });

    it('rejects an old inspected view after A to B to A navigation', async () => {
        await refreshTrackerHistory();
        await ensureDatabaseCampaignLoaded('chat-b');
        await ensureDatabaseCampaignLoaded('chat-a');
        await expect(restoreTrackerHistory(0)).rejects.toThrow('Reload Tracker history');
        expect(requests.filter(request => request.url.endsWith('/undo'))).toHaveLength(0);
    });

    it('serializes edits typed during restoration without overwriting their visible text', async () => {
        await refreshTrackerHistory();
        const original = appStateClient.post.getMockImplementation();
        let release;
        let entered;
        const started = new Promise(resolve => { entered = resolve; });
        const held = new Promise(resolve => { release = resolve; });
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url.endsWith('/undo')) { entered(); await held; }
            if (url === '/api/multihog/campaign/commit') {
                requests.push({ url, body });
                expect(body.expectedRevision).toBe(4);
                return json({ revision: ++revision, value: { currentMemo: 'New typing' } });
            }
            return original(url, body);
        });
        const restore = restoreTrackerHistory(0);
        await started;
        getRuntimeSettings().currentMemo = 'New typing';
        const edit = saveMemoDocument('New typing', 0);
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        release();
        await Promise.all([restore, edit]);
        expect(getRuntimeSettings().currentMemo).toBe('New typing');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(1);
    });
});

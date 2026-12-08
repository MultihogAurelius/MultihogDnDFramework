import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { ensureDatabaseCampaignLoaded, initializeSqliteStateStore,
    refreshTrackerHistory, restoreTrackerHistory, flushStateSaves, commitEvolutionSandboxCommand,
    getCampaignComponentRevision, loadEvolutionHistory, changeEvolutionHistory, readStateComponent, readTrackerHistoryView,
    commitCampaignValues, refreshDatabaseCampaign } from '../src/state/sqlite-state-store.js';
import { createRawMemoEditor } from '../../../multihog/raw-memo-editor.js';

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
            if (url === '/api/worldinfo/scope/get') return json({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } });
            if (url === '/api/multihog/tracker/history/list') return json({ chatId: body.chatId, revision,
                token: 'inspected-history-token', redoCount: 0,
                history: { memoHistory: ['Prior'], dungeonMapHistory: [{ maps: [] }], historyIndex: -1 } });
            if (url === '/api/multihog/tracker/history/undo') {
                if (failRestore) return json({ error: failRestore === 'HISTORY_CONFLICT' ? 'Maps changed' : 'Campaign jobs are running', code: failRestore }, 409);
                return json({ chatId: body.chatId, revision: ++revision, value: { currentMemo: 'Prior' } });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
        await initializeSqliteStateStore({ chatId: 'chat-a' });
    });
    afterEach(() => vi.restoreAllMocks());

    it('component reads expose only immutable acknowledged owning fields', () => {
        const view = readStateComponent('tracker', { fields: ['currentMemo'] });
        expect(view).toEqual({ component: 'tracker', scopeId: 'chat-a', revision: 3, value: { currentMemo: 'Live' } });
        const draft = { ...view.value, currentMemo: 'Unsaved editor value' };
        expect(draft.currentMemo).toBe('Unsaved editor value');
        expect(readStateComponent('tracker', { fields: ['currentMemo'] })).toEqual(view);
        expect(() => { view.value.currentMemo = 'Mutated'; }).toThrow();
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Live');
        expect(() => readStateComponent('tracker', { fields: ['enabled'] })).toThrow('must belong');
        expect(() => readStateComponent('browser-ui')).toThrow('Unknown state component');
        expect(() => readStateComponent('tracker', { chatId: 'chat-b' })).toThrow('not loaded');
    });

    it('component defaults are isolated and old views remain bound across campaign navigation', async () => {
        const prior = readStateComponent('tracker', { fields: ['currentMemo', 'quests'] });
        expect(Object.isFrozen(prior.value.quests)).toBe(true);
        expect(Object.keys(prior.value).sort()).toEqual(['currentMemo', 'quests']);
        await ensureDatabaseCampaignLoaded('chat-b');
        expect(prior.scopeId).toBe('chat-a');
        expect(prior.value.currentMemo).toBe('Live');
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).scopeId).toBe('chat-b');
        expect(readStateComponent('global-config', { fields: ['enabled'] })).toMatchObject({
            scopeId: 'current', revision: 0, value: { enabled: true },
        });
    });

    it('Testing Ground submits only captured intent and revisions then adopts committed state', async () => {
        const original = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url.endsWith('/sandbox/commit')) {
                requests.push({ url, body }); revision++;
                return json({ ok: true, chatId: body.chatId, componentRevisions: { tracker: revision } });
            }
            if (url.endsWith('/bootstrap') && revision === 4) return json({ global: { revision: 0, value: {} },
                campaign: { tracker: { revision, value: { currentMemo: 'Committed time' } } }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} });
            return original(url, body);
        });
        expect(await commitEvolutionSandboxCommand({ type: 'advance-time', minutes: 60 })).toMatchObject({ ok: true });
        const write = requests.find(request => request.url.endsWith('/sandbox/commit')).body;
        expect(write).toMatchObject({ chatId: 'chat-a', command: { type: 'advance-time', minutes: 60 },
            expectedRevisions: { tracker: 3, map: 0, scheduler: 0, 'campaign-config': 0 }, mutationId: expect.any(String) });
        expect(JSON.stringify(write)).not.toContain('Live');
        expect(getCampaignComponentRevision('chat-a', 'tracker')).toBe(4);
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Committed time');
    });

    it('Evolution undo submits an inspected history identity, not any saved payload', async () => {
        const original = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url.endsWith('/evolution/history/list')) return json({ history: [{ id: 'pass-id', token: 'checksum', undone: false }] });
            if (url.endsWith('/evolution/history/undo')) {
                requests.push({ url, body }); revision++;
                return json({ ok: true, chatId: body.chatId });
            }
            return original(url, body);
        });
        const history = await loadEvolutionHistory();
        expect(await changeEvolutionHistory('undo', history[0])).toMatchObject({ ok: true });
        const write = requests.find(request => request.url.endsWith('/evolution/history/undo')).body;
        expect(write).toMatchObject({ chatId: 'chat-a', id: 'pass-id', token: 'checksum',
            expectedRevisions: { tracker: 3, map: 0, scheduler: 0, 'campaign-config': 0 }, mutationId: expect.any(String) });
        expect(JSON.stringify(write)).not.toContain('Live');
        expect(getCampaignComponentRevision('chat-a', 'tracker')).toBe(4);
    });

    it('a sandbox acknowledgement after navigation never refreshes another campaign', async () => {
        const original = appStateClient.post.getMockImplementation();
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url.endsWith('/sandbox/commit')) {
                entered(); await new Promise(resolve => { release = resolve; });
                return json({ ok: true, chatId: body.chatId });
            }
            return original(url, body);
        });
        const pending = commitEvolutionSandboxCommand({ type: 'advance-time', minutes: 60 });
        await started;
        await ensureDatabaseCampaignLoaded('chat-b');
        const reads = requests.length; release();
        expect(await pending).toMatchObject({ ok: false, detached: true, chatId: 'chat-a' });
        expect(requests).toHaveLength(reads);
        expect(getCampaignComponentRevision('chat-b', 'tracker')).toBe(3);
    });

    it('loads only a read-only history view and restores with the inspected token and revision', async () => {
        await refreshTrackerHistory();
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Live');
        expect(readTrackerHistoryView().memos).toEqual(['Prior']);
        expect(readStateComponent('tracker').value).not.toHaveProperty('memoHistory');
        expect(requests.filter(request => request.url.includes('/commit'))).toHaveLength(0);
        expect(await restoreTrackerHistory(0)).toBe(true);
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Prior');
        expect(requests.find(request => request.url.endsWith('/undo')).body).toMatchObject({
            chatId: 'chat-a', expectedRevision: 3, token: 'inspected-history-token', index: 0, mutationId: expect.any(String),
        });
    });

    it('keeps memo/map history immutable and scoped across navigation', async () => {
        await refreshTrackerHistory(); const prior = readTrackerHistoryView();
        expect(() => prior.memos.push('Spoofed')).toThrow();
        expect(readTrackerHistoryView().memos).toBe(prior.memos); expect(prior.memos).toEqual(['Prior']);
        expect(() => prior.maps[0].maps.push('Mutate')).toThrow();
        await ensureDatabaseCampaignLoaded('chat-b');
        expect(() => readTrackerHistoryView({ chatId: 'chat-a' })).toThrow('not loaded');
        expect(readTrackerHistoryView().memos).toEqual([]); expect(prior.chatId).toBe('chat-a');
    });

    it('rejects foreign, missing-token and malformed history acknowledgements without replacing the prior inspected view', async () => {
        await refreshTrackerHistory(); const prior = readTrackerHistoryView(), original = appStateClient.post.getMockImplementation();
        for (const result of [
            { chatId: 'foreign', revision: 3, token: 'token', history: { memoHistory: [], dungeonMapHistory: [] } },
            { chatId: 'chat-a', revision: 3, history: { memoHistory: [], dungeonMapHistory: [] } },
            { chatId: 'chat-a', revision: 3, token: 'token', history: { memoHistory: ['Unpaired'], dungeonMapHistory: [] } },
        ]) {
            appStateClient.post.mockImplementation((url, body) => url.endsWith('/tracker/history/list') ? Promise.resolve(json(result)) : original(url, body));
            await expect(refreshTrackerHistory()).rejects.toThrow(); expect(readTrackerHistoryView()).toEqual(prior);
        }
        appStateClient.post.mockImplementation(original);
        expect(await restoreTrackerHistory(0)).toBe(true);
    });

    it('marks cached history stale after a local acknowledged memo write and refreshes it at the new revision', async () => {
        await refreshTrackerHistory(); const prior = readTrackerHistoryView(), original = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation((url, body) => url.endsWith('/campaign/commit')
            ? Promise.resolve(json({ revision: ++revision, value: { currentMemo: 'Changed' } })) : original(url, body));
        await commitCampaignValues({ currentMemo: 'Changed' }, { component: 'tracker', chatId: 'chat-a', expectedRevision: 3, mutationId: 'change' });
        expect(readTrackerHistoryView().stale).toBe(true); expect(prior.revision).toBe(3);
        await expect(restoreTrackerHistory(0)).rejects.toThrow('live Tracker changed');
        await refreshDatabaseCampaign('chat-a'); expect(readTrackerHistoryView()).toMatchObject({ revision: 4, stale: false });
        await refreshTrackerHistory(); expect(readTrackerHistoryView()).toMatchObject({ revision: 4, stale: false });
    });

    it('does not change the live memo or map view when restoration conflicts', async () => {
        await refreshTrackerHistory();
        failRestore = 'HISTORY_CONFLICT';
        await expect(restoreTrackerHistory(0)).rejects.toMatchObject({ code: 'HISTORY_CONFLICT', message: 'Maps changed' });
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Live');
        expect(readTrackerHistoryView().memos).toEqual(['Prior']);
        expect(appStateClient.failWrite).not.toHaveBeenCalled();
        failRestore = false;
        await refreshTrackerHistory();
        expect(await restoreTrackerHistory(0)).toBe(true);
    });

    it('can retry a blocked restore after the campaign jobs finish without reloading', async () => {
        await refreshTrackerHistory();
        failRestore = 'GENERATION_IN_PROGRESS';
        await expect(restoreTrackerHistory(0)).rejects.toMatchObject({ code: failRestore, message: 'Campaign jobs are running' });
        expect(appStateClient.failWrite).not.toHaveBeenCalled();
        await expect(flushStateSaves()).resolves.toBeUndefined();
        failRestore = false;
        expect(await restoreTrackerHistory(0)).toBe(true);
    });

    it('rejects an old inspected view after A to B to A navigation', async () => {
        await refreshTrackerHistory();
        await ensureDatabaseCampaignLoaded('chat-b');
        await ensureDatabaseCampaignLoaded('chat-a');
        await expect(restoreTrackerHistory(0)).rejects.toThrow('Reload Tracker history');
        expect(requests.filter(request => request.url.endsWith('/undo'))).toHaveLength(0);
    });

    it('retains a raw draft typed during restoration but refuses to rebase its revision', async () => {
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
        const fence = new AbortController();
        const editor = createRawMemoEditor({ identity: () => ({ state: 'loaded', chatId: 'chat-a' }), signal: () => fence.signal });
        editor.stage('New typing', 0);
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        release();
        await expect(restore).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        await expect(flushStateSaves()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(editor.hasPending).toBe(true);
        fence.abort();
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
    });
});

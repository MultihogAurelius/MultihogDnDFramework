import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import {
    flushStateSaves,
    readTrackerHistoryView,
    initializeSqliteStateStore,
    ensureDatabaseCampaignLoaded,
    installDatabaseChatChangeGuard,
    refreshDatabaseCampaign,
    readStateComponent,
    commitCampaignValues,
    saveDirectPromptDraft,
} from '../src/state/sqlite-state-store.js';
import { createRawMemoEditor } from '../../../multihog/raw-memo-editor.js';

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('server-committed campaign refresh', () => {
    it('cleans retired scene-art session copies only after successful database bootstrap', async () => {
        const values = new Map([['rpg_rt_last_loc_chat-1', 'old location'], ['rpg_rt_last_loc_chatlen_chat-1', '20'], ['panel-tab', 'visuals']]);
        vi.stubGlobal('sessionStorage', {
            get length() { return values.size; },
            key: index => [...values.keys()][index],
            removeItem: key => values.delete(key),
        });
        try {
            appStateClient.post.mockRejectedValueOnce(new Error('Unavailable'));
            await expect(initializeSqliteStateStore({ chatId: 'chat-1' })).rejects.toThrow('Unavailable');
            expect(values.size).toBe(3);
            await initializeSqliteStateStore({ chatId: 'chat-1' });
            expect([...values]).toEqual([['panel-tab', 'visuals']]);
        } finally { vi.unstubAllGlobals(); }
    });

    let requests;
    let server;

    it.each([
        {}, { scopeId: 'chat-1' }, { scopeId: 'other', scopeState: { revision: 1, value: {} } },
        { scopeId: 'chat-1', scopeState: { revision: -1, value: {} } },
        { scopeId: 'chat-1', scopeState: { revision: 1, value: [] } },
    ])('refuses incomplete or wrong-scope bodies instead of hydrating empty lore: %j', async invalid => {
        const post = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation((url, body) => url === '/api/worldinfo/scope/get' ? json(invalid) : post(url, body));
        await expect(initializeSqliteStateStore({ chatId: 'chat-1' })).rejects.toMatchObject({ code: 'INVALID_SCOPE_ACK' });
        expect(requests.some(request => request.url === '/api/worldinfo/scope/save')).toBe(false);
    });

    it('tracks scope revisions independently of metadata-only history without copying lore into component state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        expect(readStateComponent('tracker').value).not.toHaveProperty('activeRouterKeys');
        server.loreScope = { revision: 2, value: { activeRouterKeys: ['NPC:2'], keywordActivatedKeys: ['NPC:2'], routerLog: [{ reason: 'Committed' }] } };
        expect((await refreshDatabaseCampaign('chat-1')).loreScopeChanged).toBe(true);
        expect((await refreshDatabaseCampaign('chat-1')).loreScopeChanged).toBe(false);
        expect(readStateComponent('global-config').value).not.toHaveProperty('routerLog');
        expect(requests.some(request => request.url === '/api/worldinfo/history/list')).toBe(false);
    });

    beforeEach(() => {
        requests = [];
        server = {
            campaign: {
                tracker: { revision: 3, value: { currentMemo: 'Before', lastDelta: 'old delta' } },
                scheduler: { revision: 7, value: { routerLastRunAt: 10 } },
            },
            history: { memoHistory: ['Older'], dungeonMapHistory: [null] },
            loreScope: { revision: 1, value: { activeRouterKeys: ['NPC:1'] } },
        };
        vi.spyOn(appStateClient, 'beginWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'finishWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'failWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'blockWrites').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'markMultihogLoaded').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(() => () => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            requests.push({ url, body });
            if (url === '/api/multihog/bootstrap') {
                return json({
                    global: structuredClone(server.global || { revision: 0, value: {} }),
                    campaign: body.chatId ? structuredClone(server.campaign) : {},
                    history: body.chatId ? structuredClone(server.history) : { memoHistory: [], dungeonMapHistory: [] },
                    summary: { campaignCount: 1 },
                });
            }
            if (url === '/api/worldinfo/scope/get') return json({ scopeId: body.scopeId, scopeState: structuredClone(server.loreScope) });
            if (url === '/api/multihog/campaign/commit') {
                const document = server.campaign[body.component];
                if (body.expectedRevision !== document.revision) {
                    return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 });
                }
                for (const operation of body.operations) {
                    if (operation.type === 'set') document.value[operation.path] = operation.value;
                    else delete document.value[operation.path];
                }
                document.revision += 1;
                return json({ revision: document.revision, value: document.value });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('does not publish generated visual labels when another component has a pending-write conflict', async () => {
        server.campaign.visual = { revision: 2, value: { customPortraits: { sera: 'old-image' } } };
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const before = readStateComponent('visual', { fields: ['customPortraits'] });
        await saveDirectPromptDraft('routerDirectPrompt', 'Unsent', 60_000);
        server.campaign['campaign-config'] = { revision: 1, value: { routerDirectPrompt: 'Server changed' } };
        server.campaign.visual.value.customPortraits = { sera: 'new-image' };
        try {
            await expect(refreshDatabaseCampaign('chat-1')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
            expect(readStateComponent('visual', { fields: ['customPortraits'] })).toEqual(before);
        } finally { await initializeSqliteStateStore({ chatId: 'chat-1' }); }
    });

    it('cannot publish an old campaign scope revision after a newer arrival finishes', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const post = appStateClient.post.getMockImplementation(); let release;
        appStateClient.post.mockImplementation((url, body) => url === '/api/worldinfo/scope/get' && body.scopeId === 'chat-2'
            ? new Promise(resolve => { release = resolve; }) : post(url, body));
        const old = ensureDatabaseCampaignLoaded('chat-2');
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        await ensureDatabaseCampaignLoaded('chat-3');
        release(json({ scopeId: 'chat-2', scopeState: { revision: 99, value: {} } }));
        expect(await old).toBe(false);
        expect(readStateComponent('tracker').scopeId).toBe('chat-3');
        expect((await refreshDatabaseCampaign('chat-3')).loreScopeChanged).toBe(false);
    });

    it('refreshes generated visual labels at the same revision without issuing a visual write', async () => {
        server.campaign.visual = { revision: 2, value: { visualReferences: { subject: 'retained-image' },
            customPortraits: { sera: 'retained-image' }, visualReferencesByEntryId: {
                'NPC:1': { subjectId: 'subject', reference: 'retained-image', available: true, label: 'Sera', category: 'NPC' },
            } } };
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.campaign.visual.value.customPortraits = { serena: 'retained-image' };
        server.campaign.visual.value.visualReferencesByEntryId['NPC:1'].label = 'Serena';
        await refreshDatabaseCampaign('chat-1');
        const view = readStateComponent('visual', { chatId: 'chat-1', fields: ['visualReferences', 'customPortraits', 'visualReferencesByEntryId'] });
        expect(view.revision).toBe(2);
        expect(view.value.visualReferences).toEqual({ subject: 'retained-image' });
        expect(view.value.customPortraits).toEqual({ serena: 'retained-image' });
        expect(view.value.visualReferencesByEntryId['NPC:1'].label).toBe('Serena');
        expect(readStateComponent('visual', { fields: ['customPortraits'] }).value.customPortraits).toEqual({ serena: 'retained-image' });
        expect(requests.some(request => request.url.endsWith('/commit'))).toBe(false);
    });

    it('adopts the tracker memo, delta, history, and revision written by a server job', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.campaign.tracker = { revision: 4, value: { currentMemo: 'After', lastDelta: 'new delta' } };
        server.history.memoHistory = ['After', 'Before', 'Older'];
        server.history.dungeonMapHistory = [null, null, null];

        const result = await refreshDatabaseCampaign('chat-1');

        expect(result).toEqual({ refreshed: true, components: ['tracker'], loreScopeChanged: false });
        const settings = readStateComponent('tracker', { fields: ['currentMemo', 'lastDelta'] }).value;
        expect(settings.currentMemo).toBe('After');
        expect(settings.lastDelta).toBe('new delta');
        expect(readTrackerHistoryView().memos).toEqual(['After', 'Before', 'Older']);
        expect(settings).not.toHaveProperty('memoHistory');
        expect(readStateComponent('scheduler', { fields: ['routerLastRunAt'] }).value.routerLastRunAt).toBe(10);

        await commitCampaignValues({ npcRelationshipValues: { 'NPC:1': { friendship: 2, affection: 0 } } },
            { chatId: 'chat-1', component: 'tracker', expectedRevision: 4 });
        expect(requests.at(-1).body).toMatchObject({ component: 'tracker', expectedRevision: 4 });
    });

    it('validates paired history before publishing any incoming global or campaign state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const beforeTracker = readStateComponent('tracker', { fields: ['currentMemo'] }), beforeHistory = readTrackerHistoryView();
        const beforeGlobal = readStateComponent('global-config', { fields: ['debugMode'] });
        server.global = { revision: 1, value: { debugMode: true } };
        server.campaign.tracker = { revision: 4, value: { currentMemo: 'Must not publish' } };
        server.history = { memoHistory: ['Unpaired'], dungeonMapHistory: [] };
        await expect(refreshDatabaseCampaign('chat-1', { includeGlobal: true })).rejects.toThrow('invalid bounded view');
        expect(readStateComponent('tracker', { fields: ['currentMemo'] })).toEqual(beforeTracker);
        expect(readStateComponent('global-config', { fields: ['debugMode'] })).toEqual(beforeGlobal);
        expect(readTrackerHistoryView()).toEqual(beforeHistory);
    });

    it('reports no change when every component revision is already current', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        await expect(refreshDatabaseCampaign('chat-1'))
            .resolves.toEqual({ refreshed: false, components: [], loreScopeChanged: false });
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
    });

    it('keeps an unsaved edit but refuses to rebase it onto a newer committed revision', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const fence = new AbortController();
        const editor = createRawMemoEditor({ identity: () => ({ state: 'loaded', chatId: 'chat-1' }), signal: () => fence.signal });
        editor.stage('Typed locally', 0);
        server.campaign.tracker = { revision: 4, value: { currentMemo: 'Server memo', lastDelta: 'new delta' } };

        await refreshDatabaseCampaign('chat-1');

        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Server memo');
        expect(editor.hasPending).toBe(true);
        await expect(flushStateSaves()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        fence.abort();
        expect(server.campaign.tracker).toMatchObject({ revision: 4, value: { currentMemo: 'Server memo' } });
        expect(requests.filter(request => request.url === '/api/multihog/campaign/commit')).toEqual([]);
    });

    it('adopts lore scope changes committed by the Lorebook Agent', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.loreScope = { revision: 2, value: { activeRouterKeys: ['NPC:1', 'LOC:2'] } };

        const result = await refreshDatabaseCampaign('chat-1');

        expect(result).toEqual({ refreshed: true, components: [], loreScopeChanged: true });
        expect(() => readStateComponent('tracker', { fields: ['activeRouterKeys'] })).toThrow('Read fields must belong');
    });

    it('does nothing for a campaign that is no longer active', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const before = requests.length;
        await expect(refreshDatabaseCampaign('chat-2'))
            .resolves.toEqual({ refreshed: false, components: [], loreScopeChanged: false });
        expect(requests).toHaveLength(before);
    });

    it('loads a blank campaign from component defaults without copying the departing campaign or global values', async () => {
        server.global = { revision: 1, value: { enabled: false } };
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.campaign = {};
        await ensureDatabaseCampaignLoaded('blank-chat');
        expect(readStateComponent('tracker', { fields: ['currentMemo'] })).toMatchObject({ scopeId: 'blank-chat', revision: 0, value: { currentMemo: '' } });
        expect(readStateComponent('scheduler', { fields: ['routerLastRunAt'] }).value.routerLastRunAt).toBe(0);
        expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(false);
        expect(requests.filter(row => row.url.endsWith('/commit'))).toHaveLength(0);
    });

    it('adopts global configuration without replacing campaign or UI-local fields', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.global = { revision: 1, value: { enabled: false } };
        const result = await refreshDatabaseCampaign('chat-1', { includeGlobal: true });
        expect(result.globalChanged).toBe(true);
        expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(false);
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
        server.global = { revision: 2, value: {} };
        await refreshDatabaseCampaign('chat-1', { includeGlobal: true });
        expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(true);
    });

    it('does not adopt a refresh response after core navigation, including its global revision', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const post = appStateClient.post.getMockImplementation();
        let release;
        appStateClient.post.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const refreshing = refreshDatabaseCampaign('chat-1', { includeGlobal: true });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        await ensureDatabaseCampaignLoaded('chat-2');
        release(json({ global: { revision: 1, value: { enabled: false } },
            campaign: { tracker: { revision: 100, value: { currentMemo: 'Wrong chat' } } } }));
        await refreshing;
        expect(readStateComponent('global-config', { fields: ['enabled'] }).value.enabled).toBe(true);
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
        appStateClient.post.mockImplementation(post);
    });

    it('publishes an arriving campaign only after scope load and rejects a superseded load', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const post = appStateClient.post.getMockImplementation();
        let release;
        appStateClient.post.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const old = ensureDatabaseCampaignLoaded('chat-2');
        await ensureDatabaseCampaignLoaded('chat-3');
        release(json({ global: { revision: 0, value: {} },
            campaign: { tracker: { revision: 5, value: { currentMemo: 'Delayed wrong chat' } } } }));
        await old;
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
        appStateClient.post.mockImplementation(post);
        await ensureDatabaseCampaignLoaded('');
        expect(() => readStateComponent('tracker', { fields: ['currentMemo'] })).toThrow('not loaded');
        expect(readStateComponent('global-config').value).not.toHaveProperty('activeRouterKeys');
    });

    it('the navigation guard flushes the departure but cannot publish a failed arrival', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        let guard;
        vi.spyOn(appStateClient, 'registerChatChangeGuard').mockImplementation(value => { guard = value; });
        const departing = vi.fn();
        installDatabaseChatChangeGuard(departing);
        const count = requests.length;
        await guard.before('chat-that-will-fail-to-load');
        expect(departing).toHaveBeenCalledWith('chat-1');
        expect(requests).toHaveLength(count);
        expect(readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Before');
    });
});

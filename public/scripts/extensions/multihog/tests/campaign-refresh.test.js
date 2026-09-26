import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import {
    flushStateSaves,
    getRuntimeSettings,
    initializeSqliteStateStore,
    refreshDatabaseCampaign,
    saveCampaignFields,
    saveMemoDocument,
} from '../src/state/sqlite-state-store.js';

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('server-committed campaign refresh', () => {
    let requests;
    let server;

    beforeEach(() => {
        requests = [];
        server = {
            campaign: {
                tracker: { revision: 3, value: { currentMemo: 'Before', lastDelta: 'old delta' } },
                scheduler: { revision: 7, value: { routerLastRunAt: 10 } },
            },
            history: { memoHistory: ['Older'], dungeonMapHistory: [] },
            loreScope: { revision: 1, value: { activeRouterKeys: ['NPC:1'] } },
        };
        vi.spyOn(appStateClient, 'beginWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'finishWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'failWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'markMultihogLoaded').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(() => () => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            requests.push({ url, body });
            if (url === '/api/multihog/bootstrap') {
                return json({
                    global: { revision: 0, value: {} },
                    campaign: structuredClone(server.campaign),
                    history: structuredClone(server.history),
                    summary: { campaignCount: 1 },
                });
            }
            if (url === '/api/worldinfo/history/list') return json({ scopeState: structuredClone(server.loreScope) });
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

    it('adopts the tracker memo, delta, history, and revision written by a server job', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.campaign.tracker = { revision: 4, value: { currentMemo: 'After', lastDelta: 'new delta' } };
        server.history.memoHistory = ['After', 'Before', 'Older'];

        const result = await refreshDatabaseCampaign('chat-1');

        expect(result).toEqual({ refreshed: true, components: ['tracker'], loreScopeChanged: false });
        const settings = getRuntimeSettings();
        expect(settings.currentMemo).toBe('After');
        expect(settings.lastDelta).toBe('new delta');
        expect(settings.memoHistory).toEqual(['After', 'Before', 'Older']);
        expect(settings.routerLastRunAt).toBe(10);

        settings.npcRelationshipValues = { 'NPC:1': { friendship: 2, affection: 0 } };
        await saveCampaignFields('npcRelationshipValues');
        expect(requests.at(-1).body).toMatchObject({ component: 'tracker', expectedRevision: 4 });
    });

    it('reports no change when every component revision is already current', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        await expect(refreshDatabaseCampaign('chat-1'))
            .resolves.toEqual({ refreshed: false, components: [], loreScopeChanged: false });
        expect(getRuntimeSettings().currentMemo).toBe('Before');
    });

    it('keeps an unsaved local memo edit and lands it on the adopted revision', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        getRuntimeSettings().currentMemo = 'Typed locally';
        const pending = saveMemoDocument('Typed locally', 60_000);
        server.campaign.tracker = { revision: 4, value: { currentMemo: 'Server memo', lastDelta: 'new delta' } };

        await refreshDatabaseCampaign('chat-1');

        expect(getRuntimeSettings().currentMemo).toBe('Typed locally');
        expect(getRuntimeSettings().lastDelta).toBe('new delta');
        await flushStateSaves();
        await pending;
        expect(server.campaign.tracker).toMatchObject({ revision: 5, value: { currentMemo: 'Typed locally' } });
    });

    it('adopts lore scope changes committed by the Lorebook Agent', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        server.loreScope = { revision: 2, value: { activeRouterKeys: ['NPC:1', 'LOC:2'] } };

        const result = await refreshDatabaseCampaign('chat-1');

        expect(result).toEqual({ refreshed: true, components: [], loreScopeChanged: true });
        expect(getRuntimeSettings().activeRouterKeys).toEqual(['NPC:1', 'LOC:2']);
    });

    it('does nothing for a campaign that is no longer active', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-1' });
        const before = requests.length;
        await expect(refreshDatabaseCampaign('chat-2'))
            .resolves.toEqual({ refreshed: false, components: [], loreScopeChanged: false });
        expect(requests).toHaveLength(before);
    });
});

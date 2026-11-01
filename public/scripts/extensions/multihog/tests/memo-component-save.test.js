import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import {
    getCommittedPromptValues,
    flushStateSaves,
    initializeSqliteStateStore,
    saveDirectPromptDraft,
    commitGlobalValues,
    commitCampaignValues,
    commitVisualReferenceValue,
    renameMemoActorValue,
    reassignVisualReferenceValue,
    clearVisualReferenceValues,
    commitNpcLibraryOperations,
    readStateComponent,
    registerStateSaveDrain,
    getStateStoreStatus,
} from '../src/state/sqlite-state-store.js';

function commitMemoField(currentMemo) {
    const view = readStateComponent('tracker', { fields: ['currentMemo'] });
    return commitCampaignValues({ currentMemo }, { chatId: view.scopeId, component: 'tracker', expectedRevision: view.revision });
}

describe('tracker-only memo persistence', () => {
    let requests;
    let globalDocument;

    beforeEach(() => {
        requests = [];
        globalDocument = {};
        vi.spyOn(appStateClient, 'beginWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'finishWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'failWrite').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'markMultihogLoaded').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'onStartupReady').mockImplementation(() => () => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            requests.push({ url, body });
            if (url === '/api/multihog/media/store') {
                return new Response(JSON.stringify({ reference: '/user/files/multihog-map-test.png' }), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                });
            }
            if (url === '/api/multihog/bootstrap') {
                return new Response(JSON.stringify({
                    global: { revision: 0, value: {} },
                    campaign: {
                        tracker: { revision: 3, value: { currentMemo: 'Before' } },
                        scheduler: { revision: 7, value: { routerLastRunAt: 10, routerLastRunChatLength: 2 } },
                        'campaign-config': { revision: 2, value: { stockPrompts: { stats: 'Existing' } } },
                    },
                    history: { memoHistory: [], dungeonMapHistory: [] }, summary: { campaignCount: 1 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url === '/api/multihog/campaign/commit') {
                if (body.component === 'campaign-config') {
                    const value = { stockPrompts: { stats: 'Existing' } };
                    for (const operation of body.operations) {
                        if (operation.type === 'set') value[operation.path] = operation.value;
                        else delete value[operation.path];
                    }
                    return new Response(JSON.stringify({ revision: body.expectedRevision + 1, value }), {
                        status: 200, headers: { 'Content-Type': 'application/json' },
                    });
                }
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
            if (url === '/api/multihog/global/commit') {
                for (const operation of body.operations) {
                    if (operation.type === 'set') globalDocument[operation.path] = operation.value;
                    else if (operation.type === 'delete') delete globalDocument[operation.path];
                }
                return new Response(JSON.stringify({ revision: requests.filter(request => request.url === url).length, value: globalDocument }), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                });
            }
            if (url === '/api/worldinfo/scope/get') {
                return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    it('writes explicit scheduler values without serializing any other component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await commitCampaignValues({ routerLastRunAt: 20 }, { chatId: 'chat-uuid', component: 'scheduler', expectedRevision: 7 });
        expect(requests.at(-1)).toEqual({ url: '/api/multihog/campaign/commit', body: {
            chatId: 'chat-uuid', component: 'scheduler', expectedRevision: 7, mutationId: expect.any(String),
            operations: [{ type: 'set', path: 'routerLastRunAt', value: 20 }],
        } });
    });

    it('writes relationship values and their bounded log through only the tracker component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const values = { npcRelationshipValues: { 'NPC:4': { friendship: 3, affection: 0 } },
            npcRelationshipLog: { 'NPC:4': [{ delta: 3 }] } };
        await commitCampaignValues(values, { chatId: 'chat-uuid', component: 'tracker', expectedRevision: 3 });
        expect(requests.at(-1).body).toEqual({ chatId: 'chat-uuid', component: 'tracker', expectedRevision: 3,
            mutationId: expect.any(String), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
        expect(requests.filter(row => row.url.endsWith('/commit'))).toHaveLength(1);
    });

    it('rejects foreign authority fields and unloaded targets before dispatch', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await expect(commitCampaignValues({ debugMode: true }, { component: 'tracker', expectedRevision: 3 }))
            .rejects.toThrow('Read fields must belong');
        await expect(commitCampaignValues({ routerLastRunAt: 20 }, { chatId: 'other-chat', component: 'scheduler', expectedRevision: 7 }))
            .rejects.toMatchObject({ code: 'CAMPAIGN_NOT_LOADED' });
        for (const field of ['trackerCollapsed', 'activeRouterKeys', 'currentMemo']) {
            await expect(commitGlobalValues({ [field]: true }, { expectedRevision: 0 })).rejects.toThrow('Read fields must belong');
        }
        await expect(commitGlobalValues({ enabled: false }, { expectedRevision: 0 })).rejects.toThrow('captured runtime intent');
        expect(requests.filter(row => row.url.endsWith('/commit'))).toHaveLength(0);
    });

    it('deletes a stored override when an explicit value returns to its factory default', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await commitCampaignValues({ routerLastRunAt: 0 }, { component: 'scheduler', expectedRevision: 7 });
        expect(requests.at(-1).body.operations).toEqual([{ type: 'delete', path: 'routerLastRunAt' }]);
    });

    it('writes sparse global metadata without persisting unrelated pending values', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const pending = { onboardingGenre: 'unsaved' };
        await commitGlobalValues({ debugMode: true }, { expectedRevision: 0 });
        expect(requests.at(-1).body.operations).toEqual([
            { type: 'set', path: 'debugMode', value: true },
            { type: 'set', path: 'factoryVersion', value: expect.any(String) },
            { type: 'set', path: 'customizedPaths', value: ['debugMode'] },
        ]);
        expect(globalDocument).not.toHaveProperty('onboardingGenre');
        expect(pending.onboardingGenre).toBe('unsaved');
        await commitGlobalValues({ onboardingGenre: 'scifi' }, { expectedRevision: 1 });
        expect(globalDocument.customizedPaths).toEqual(['debugMode', 'onboardingGenre']);
    });

    it('keeps an explicit default global write sparse and excludes release metadata from customization paths', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await commitGlobalValues({ debugMode: false }, { expectedRevision: 0 });
        expect(globalDocument).not.toHaveProperty('debugMode');
        await commitGlobalValues({ debugMode: false }, { expectedRevision: 1 });
        expect(requests.filter(row => row.url.endsWith('/commit'))).toHaveLength(1);
        await commitGlobalValues({ lastResetVersion: 'test-release', promptDefaultsRelease: { version: 'test-release' } }, { expectedRevision: 1 });
        expect(globalDocument.customizedPaths).toEqual([]);
        expect(JSON.stringify(globalDocument).length).toBeLessThan(150 * 1024);
    });

    it.each(['customFields', 'customSyspromptLibrary', 'gameSystems', 'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'gameCartridges'])
    ('rejects %s through the explicit generic writer without dispatch or setup mutation', async field => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const before = readStateComponent('campaign-config', { fields: ['setup'] });
        await expect(commitGlobalValues({ [field]: [] }, { expectedRevision: 0 })).rejects.toThrow('owning catalog intent');
        await flushStateSaves();
        expect(requests.filter(row => row.url.endsWith('/commit'))).toHaveLength(0);
        expect(readStateComponent('campaign-config', { fields: ['setup'] })).toEqual(before);
    });

    it('stores panel background media before committing only its file reference', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const image = 'data:image/png;base64,dGVzdA==';
        await commitGlobalValues({ panelBgImage: image }, { expectedRevision: 0 });
        expect(requests.map(row => row.url)).toEqual(['/api/multihog/bootstrap', '/api/worldinfo/scope/get',
            '/api/multihog/media/store', '/api/multihog/global/commit']);
        expect(globalDocument.panelBgImage).toBe('/user/files/multihog-map-test.png');
        expect(requests.at(-1).body.operations).not.toContainEqual({ type: 'set', path: 'panelBgImage', value: image });
    });

    it('captures detached global values before a media upload yields', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const original = appStateClient.post.getMockImplementation(); let release;
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url === '/api/multihog/media/store') await new Promise(resolve => { release = resolve; });
            return original(url, body);
        });
        const values = { panelBgImage: 'data:image/png;base64,b2xk', npcMajorWords: 111 };
        const saving = commitGlobalValues(values, { expectedRevision: 0 });
        values.npcMajorWords = 222; values.panelBgImage = 'data:image/png;base64,bmV3'; release();
        await saving;
        expect(globalDocument.npcMajorWords).toBe(111);
        expect(globalDocument.panelBgImage).toBe('/user/files/multihog-map-test.png');
    });

    it('does not read or commit unrelated theme presets when saving one explicit theme', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = { mapTheme: { backgroundImage: '/user/files/theme.png' } };
        Object.defineProperty(settings, 'savedMapThemePresets', { configurable: true, get() { throw new Error('Unowned read'); } });
        try {
            await commitGlobalValues(settings, { expectedRevision: 0 });
            expect(requests.at(-1).body.operations.some(operation => operation.path === 'savedMapThemePresets')).toBe(false);
        } finally { delete settings.savedMapThemePresets; }
    });

    it('blocks every subsequent component write after a server conflict until explicit bootstrap', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const original = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => url.endsWith('/commit')
            ? new Response(JSON.stringify({ error: 'Conflict' }), { status: 409 }) : original(url, body));
        await expect(commitGlobalValues({ debugMode: true }, { expectedRevision: 0 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        const writes = () => appStateClient.post.mock.calls.filter(([url]) => url.endsWith('/commit')).length;
        expect(writes()).toBe(1);
        await expect(commitCampaignValues({ routerLastRunAt: 20 }, { component: 'scheduler', expectedRevision: 7 }))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(writes()).toBe(1); expect(getStateStoreStatus().unsafe).toBe(true);
        appStateClient.post.mockImplementation(original);
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await commitGlobalValues({ debugMode: true }, { expectedRevision: 0 });
        expect(writes()).toBe(2); expect(getStateStoreStatus().unsafe).toBe(false);
    });

    it('fails closed instead of spinning when a controller drain does not finish its registration', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-a' });
        const drain = vi.fn(async () => {}), unregister = registerStateSaveDrain(drain);
        try { await expect(flushStateSaves()).rejects.toMatchObject({ code: 'CONTROLLER_SAVE_INCOMPLETE' }); expect(drain).toHaveBeenCalledTimes(1); }
        finally { unregister(); }
    });

    it('replays a lost-acknowledgement campaign leaf with the exact mutation ID and clears only its own failure', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-a' });
        const original = appStateClient.post.getMockImplementation(); let first = true;
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/campaign/commit') return original(url, body);
            requests.push({ url, body });
            if (first) { first = false; throw new Error('Lost acknowledgement'); }
            return new Response(JSON.stringify({ revision: 1, value: { dungeonMapRevealAll: true } }));
        });
        const options = { chatId: 'chat-a', component: 'map', expectedRevision: 0, mutationId: 'reveal-retry' };
        await expect(commitCampaignValues({ dungeonMapRevealAll: true }, options)).rejects.toThrow('Lost acknowledgement');
        expect(getStateStoreStatus().unsafe).toBe(true);
        await expect(commitCampaignValues({ dungeonMapRevealAll: true }, options)).resolves.toMatchObject({ scopeId: 'chat-a', revision: 1 });
        const writes = requests.filter(row => row.url === '/api/multihog/campaign/commit');
        expect(writes).toHaveLength(2); expect(writes[0].body).toEqual(writes[1].body); expect(writes[0].body.mutationId).toBe('reveal-retry');
        expect(getStateStoreStatus().unsafe).toBe(false);
    });

    it('sends the strict actor rename contract and refreshes only after a verified acknowledgement', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-a' });
        const request = { chatId: 'chat-a', actorId: 'actor-uuid', label: 'Captain', expectedChatRevision: 8,
            expectedTrackerRevision: 3, mutationId: 'rename-id' };
        const originalPost = appStateClient.post.getMockImplementation();
        vi.mocked(appStateClient.post).mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/tracker/actors/rename') return originalPost(url, body);
            requests.push({ url, body });
            return new Response(JSON.stringify({ chatId: 'chat-a', chatRevision: 8, actorId: 'actor-uuid', label: 'Captain',
                componentRevisions: { tracker: 4 } }), { status: 200 });
        });
        const result = await renameMemoActorValue(request);
        expect(result.detached).toBe(false);
        expect(requests.find(row => row.url.endsWith('/actors/rename')).body).toEqual(request);
        expect(requests.filter(row => row.url === '/api/multihog/bootstrap').length).toBeGreaterThan(1);
        await expect(renameMemoActorValue({ ...request, expectedTrackerRevision: 1 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });

    it('rejects obsolete whole-catalog saves before sending or staging them', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await expect(commitGlobalValues({ npcLibrary: [{ id: 'browser-id', name: 'Forged' }] }, { expectedRevision: 0 })).rejects.toThrow('immutable record intents');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        expect(readStateComponent('global-config').value.npcLibrary).toEqual([]);
    });

    it('serializes detached library intents and rejects a stale queued editor before sending', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/npc-library/commit') return originalPost(url, body);
            requests.push({ url, body });
            return new Response(JSON.stringify({ revision: 1, value: { npcLibrary: [{ id: 'server-id', name: 'Sera' }] },
                affectedIds: ['server-id'], records: [{ id: 'server-id', name: 'Sera' }] }), { status: 200 });
        });
        const operations = [{ op: 'create', name: 'Sera', content: 'Captain', keys: ['Sera'] }];
        const first = commitNpcLibraryOperations(operations, { expectedRevision: 0, mutationId: 'catalog-edit' });
        const stale = commitNpcLibraryOperations(operations, { expectedRevision: 0 });
        operations[0].name = 'Later local edit';
        await first;
        await expect(stale).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(readStateComponent('global-config').revision).toBe(1);
        expect(readStateComponent('global-config', { fields: ['npcLibrary'] }).value.npcLibrary).toEqual([{ id: 'server-id', name: 'Sera' }]);
        expect(requests.filter(request => request.url.endsWith('/npc-library/commit'))).toEqual([{
            url: '/api/multihog/npc-library/commit', body: expect.objectContaining({ expectedRevision: 0, mutationId: 'catalog-edit',
                operations: [{ op: 'create', name: 'Sera', content: 'Captain', keys: ['Sera'] }] }),
        }]);
    });

    it('serializes subject-bound visual approvals and adopts only acknowledged visual state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/images/reference/commit') return originalPost(url, body);
            requests.push({ url, body });
            return new Response(JSON.stringify({ revision: 1, scopeId: 'chat-uuid',
                value: { customPortraits: { sera: '/api/multihog/images/media/hash' } } }), { status: 200 });
        });
        const context = { chatId: 'chat-uuid', expectedChatRevision: 3, expectedVisualRevision: 0,
            target: { subjectId: 'subject-uuid', subjectChecksum: 'a'.repeat(64) } };
        await commitVisualReferenceValue('data:image/png;base64,AQID', context, 'manual-approval');
        expect(readStateComponent('visual').revision).toBe(1);
        expect(readStateComponent('visual', { fields: ['customPortraits'] }).value.customPortraits.sera).toBe('/api/multihog/images/media/hash');
        expect(requests.filter(request => request.url.endsWith('/reference/commit'))).toEqual([{
            url: '/api/multihog/images/reference/commit', body: expect.objectContaining({ ...context,
                reference: 'data:image/png;base64,AQID', mutationId: 'manual-approval' }),
        }]);
        await expect(commitVisualReferenceValue(null, context)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(requests.filter(request => request.url.endsWith('/reference/commit'))).toHaveLength(1);
    });

    it('serializes bulk clears with subject approvals without sending replacement maps', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/images/references/clear') return originalPost(url, body);
            requests.push({ url, body });
            return new Response(JSON.stringify({ revision: 1, scopeId: 'chat-uuid',
                value: { customPortraits: {}, customLocationImages: {} }, clearedReferences: 2 }), { status: 200 });
        });
        const context = { chatId: 'chat-uuid', expectedChatRevision: 3, expectedVisualRevision: 0 };
        const fields = ['customPortraits', 'customLocationImages'];
        const clearing = clearVisualReferenceValues(context, fields, 'clear-intent');
        const stale = commitVisualReferenceValue('image', { ...context, target: { subjectId: 'subject-uuid' } });
        fields.length = 0;
        await clearing;
        await expect(stale).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(readStateComponent('visual').revision).toBe(1);
        expect(requests.filter(request => request.url.includes('/images/'))).toEqual([{
            url: '/api/multihog/images/references/clear', body: expect.objectContaining({ ...context,
                fields: ['customPortraits', 'customLocationImages'], mutationId: 'clear-intent' }),
        }]);
        expect(readStateComponent('visual', { fields: ['customPortraits'] }).value.customPortraits).toEqual({});
        const clearRequest = requests.find(request => request.url.endsWith('/references/clear')).body;
        expect(clearRequest.operations).toBeUndefined();
        expect(clearRequest.expectedRevision).toBeUndefined();
    });
    it('serializes retained-image assignment on the visual queue and adopts canonical ID views only after acknowledgement', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            if (url !== '/api/multihog/images/reference/reassign') return originalPost(url, body);
            requests.push({ url, body });
            return new Response(JSON.stringify({ revision: 1, scopeId: 'chat-uuid', value: {
                visualReferences: { 'subject-uuid': 'managed-image' }, unassignedVisualReferences: {},
                customPortraits: { sera: 'managed-image' }, visualReferencesBySubjectId: {
                    'subject-uuid': { available: true, reference: 'managed-image' },
                }, visualReferencesByEntryId: { 'NPC:1': { available: true, reference: 'managed-image' } },
            } }), { status: 200 });
        });
        const context = { chatId: 'chat-uuid', expectedChatRevision: 3, expectedVisualRevision: 0,
            target: { subjectId: 'subject-uuid', subjectChecksum: 'a'.repeat(64) } };
        const assigning = reassignVisualReferenceValue('retained-uuid', context, 'reviewed-image');
        const stale = clearVisualReferenceValues(context, ['customPortraits'], 'overlapping-clear');
        await assigning;
        await expect(stale).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(readStateComponent('visual').value.visualReferences).toEqual({ 'subject-uuid': 'managed-image' });
        expect(readStateComponent('visual', { fields: ['visualReferencesByEntryId'] }).value.visualReferencesByEntryId['NPC:1'].reference).toBe('managed-image');
        expect(requests.filter(request => request.url.includes('/images/'))).toEqual([{
            url: '/api/multihog/images/reference/reassign', body: expect.objectContaining({ ...context,
                unassignedId: 'retained-uuid', mutationId: 'reviewed-image' }),
        }]);
        expect(requests.at(-1).body.reference).toBeUndefined();
        expect(requests.at(-1).body.operations).toBeUndefined();
    });

    it('commits detached campaign editor fields without serializing tracker or global data', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const values = { stockPrompts: { stats: 'Revised' }, modulePageSizes: { STATS: 9 } };
        const saving = commitCampaignValues(values, { chatId: 'chat-uuid', expectedRevision: 2 });
        values.stockPrompts.stats = 'Later mutation';
        const acknowledged = await saving;
        expect(acknowledged.value.stockPrompts.stats).toBe('Revised');
        expect(readStateComponent('campaign-config', { fields: ['stockPrompts'] }).value.stockPrompts.stats).toBe('Revised');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toEqual([{
            url: '/api/multihog/campaign/commit', body: expect.objectContaining({
                chatId: 'chat-uuid', component: 'campaign-config', expectedRevision: 2,
                operations: [{ type: 'set', path: 'stockPrompts', value: { stats: 'Revised' } },
                    { type: 'set', path: 'modulePageSizes', value: { STATS: 9 } }],
            }),
        }]);
    });

    it('checks campaign editor revisions inside the queue and rejects foreign fields', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const first = commitCampaignValues({ stockPrompts: { stats: 'First' } }, { expectedRevision: 2 });
        const second = commitCampaignValues({ stockPrompts: { stats: 'Stale' } }, { expectedRevision: 2 });
        await first;
        await expect(second).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        await expect(commitCampaignValues({ customFields: [] }, { expectedRevision: 3 })).rejects.toThrow('Read fields must belong');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(1);
    });

    it('does not publish campaign editor values when the server rejects the write', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const before = readStateComponent('campaign-config', { fields: ['stockPrompts'] });
        const runtimeBefore = structuredClone(readStateComponent('campaign-config', { fields: ['stockPrompts'] }).value.stockPrompts);
        vi.spyOn(appStateClient, 'post').mockResolvedValue(new Response(JSON.stringify({ error: 'Rejected', code: 'REVISION_CONFLICT' }), {
            status: 409, headers: { 'Content-Type': 'application/json' },
        }));
        await expect(commitCampaignValues({ stockPrompts: { stats: 'Not stored' } }, { expectedRevision: before.revision })).rejects.toThrow('another tab');
        expect(readStateComponent('campaign-config', { fields: ['stockPrompts'] })).toEqual(before);
        expect(readStateComponent('campaign-config', { fields: ['stockPrompts'] }).value.stockPrompts).toEqual(runtimeBefore);
    });

    it('commits detached global values without publishing pending edits', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const before = readStateComponent('global-config', { fields: ['onboardingGenre'] });
        const values = { onboardingGenre: 'Mystery' };
        const saving = commitGlobalValues(values, { expectedRevision: before.revision });
        values.onboardingGenre = 'Later mutation';
        expect(readStateComponent('global-config', { fields: ['onboardingGenre'] })).toEqual(before);
        const after = await saving;
        expect(after.value.onboardingGenre).toBe('Mystery');
        expect(readStateComponent('global-config', { fields: ['onboardingGenre'] }).value.onboardingGenre).toBe('Mystery');
        expect(Object.isFrozen(after.value)).toBe(true);
    });

    it('checks inspected global revisions inside the serialized writer', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const revision = readStateComponent('global-config', { fields: [] }).revision;
        const first = commitGlobalValues({ onboardingGenre: 'Mystery' }, { expectedRevision: revision });
        const second = commitGlobalValues({ onboardingGenre: 'Wrong' }, { expectedRevision: revision });
        await first;
        await expect(second).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(readStateComponent('global-config', { fields: ['onboardingGenre'] }).value.onboardingGenre).toBe('Mystery');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(1);
    });

    it('rejects foreign fields and does not publish a failed explicit write', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const before = readStateComponent('global-config', { fields: ['onboardingGenre'] });
        await expect(commitGlobalValues({ currentMemo: 'Wrong authority' }, { expectedRevision: before.revision }))
            .rejects.toThrow('Read fields must belong');
        vi.spyOn(appStateClient, 'post').mockResolvedValue(new Response(JSON.stringify({ error: 'Rejected', code: 'REVISION_CONFLICT' }), {
            status: 409, headers: { 'Content-Type': 'application/json' },
        }));
        await expect(commitGlobalValues({ onboardingGenre: 'Not stored' }, { expectedRevision: before.revision })).rejects.toThrow('another tab');
        expect(readStateComponent('global-config', { fields: ['onboardingGenre'] })).toEqual(before);
        expect(readStateComponent('global-config', { fields: ['onboardingGenre'] }).value.onboardingGenre).toBe(before.value.onboardingGenre);
    });

    it('writes only currentMemo to the tracker component', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await commitMemoField('After');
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
        await commitMemoField('Before');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toEqual([]);
    });

    it('derives prompt values only from acknowledgements, not pending UI edits', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const committed = getCommittedPromptValues();
        expect(committed.currentMemo).toBe('Before');
        committed.currentMemo = 'Mutated detached view';
        expect(getCommittedPromptValues().currentMemo).toBe('Before');
        await commitMemoField('After');
        expect(getCommittedPromptValues().currentMemo).toBe('After');
    });

    it('coalesces direct-prompt keystrokes into one campaign field commit', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await saveDirectPromptDraft('routerDirectPrompt', 'hello');
        await saveDirectPromptDraft('routerDirectPrompt', 'hello world');
        expect(readStateComponent('campaign-config', { fields: ['routerDirectPrompt'] }).value.routerDirectPrompt).toBe('');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        await flushStateSaves();
        expect(readStateComponent('campaign-config', { fields: ['routerDirectPrompt'] }).value.routerDirectPrompt).toBe('hello world');
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0]).toMatchObject({
            url: '/api/multihog/campaign/commit',
            body: {
                chatId: 'chat-uuid', component: 'campaign-config',
                operations: [{ type: 'set', path: 'routerDirectPrompt', value: 'hello world' }],
            },
        });
    });

    it('rejects detached and wrong-campaign direct draft controls before queueing', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const controller = new AbortController(); controller.abort();
        expect(() => saveDirectPromptDraft('routerDirectPrompt', 'Detached', 0,
            { chatId: 'chat-uuid', viewSignal: controller.signal })).toThrow('campaign changed');
        expect(() => saveDirectPromptDraft('routerDirectPrompt', 'Foreign', 0,
            { chatId: 'another-chat' })).toThrow('campaign changed');
        await flushStateSaves();
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
    });

    it('cancels an unsaved direct-prompt draft when the prompt is cleared', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await saveDirectPromptDraft('routerDirectPrompt', 'unsent');
        await saveDirectPromptDraft('routerDirectPrompt', '', 0);
        await flushStateSaves();
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
    });

});

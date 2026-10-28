import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { lorebookPromptTemplateKeys, resetLorebookPromptTemplates } from '../src/state/lorebook-prompt-templates.js';
import {
    getRuntimeSettings,
    getCommittedPromptValues,
    flushStateSaves,
    initializeSqliteStateStore,
    saveCampaignFields,
    saveDirectPromptDraft,
    saveGlobalFields,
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
    saveSettingsFields,
    saveSettingsFieldsDebounced,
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
        getRuntimeSettings().npcLibrary = [{ id: 'browser-id', name: 'Forged' }];
        await expect(saveGlobalFields('npcLibrary')).rejects.toThrow('immutable record intents');
        expect(() => saveSettingsFieldsDebounced(['npcLibrary'], 600)).toThrow('immutable record intents');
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
        expect(getRuntimeSettings().npcLibrary).toEqual([{ id: 'server-id', name: 'Sera' }]);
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
        expect(getRuntimeSettings().customPortraits.sera).toBe('/api/multihog/images/media/hash');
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
        expect(getRuntimeSettings().customPortraits).toEqual({});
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
        expect(getRuntimeSettings().visualReferencesByEntryId['NPC:1'].reference).toBe('managed-image');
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
        expect(getRuntimeSettings().stockPrompts.stats).toBe('Revised');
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
        const runtimeBefore = structuredClone(getRuntimeSettings().stockPrompts);
        vi.spyOn(appStateClient, 'post').mockResolvedValue(new Response(JSON.stringify({ error: 'Rejected', code: 'REVISION_CONFLICT' }), {
            status: 409, headers: { 'Content-Type': 'application/json' },
        }));
        await expect(commitCampaignValues({ stockPrompts: { stats: 'Not stored' } }, { expectedRevision: before.revision })).rejects.toThrow('another tab');
        expect(readStateComponent('campaign-config', { fields: ['stockPrompts'] })).toEqual(before);
        expect(getRuntimeSettings().stockPrompts).toEqual(runtimeBefore);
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
        expect(getRuntimeSettings().onboardingGenre).toBe('Mystery');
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
        expect(getRuntimeSettings().onboardingGenre).toBe(before.value.onboardingGenre);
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
        getRuntimeSettings().currentMemo = 'Unsaved';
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
        expect(getRuntimeSettings().routerDirectPrompt).toBe('');
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        await flushStateSaves();
        expect(getRuntimeSettings().routerDirectPrompt).toBe('hello world');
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

    it('writes one global field plus its derived sparse-document metadata', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().enabled = false;
        await saveGlobalFields('enabled');
        expect(requests.at(-1)).toEqual({
            url: '/api/multihog/global/commit',
            body: {
                expectedRevision: 0,
                mutationId: expect.any(String),
                operations: [
                    { type: 'set', path: 'enabled', value: false },
                    { type: 'set', path: 'factoryVersion', value: expect.any(String) },
                    { type: 'set', path: 'customizedPaths', value: ['enabled'] },
                ],
            },
        });
    });

    it('does not list unsaved runtime fields as persisted customizations', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().enabled = false;
        getRuntimeSettings().onboardingGenre = 'scifi';
        await saveGlobalFields('enabled');
        expect(globalDocument.customizedPaths).toEqual(['enabled']);
        await saveGlobalFields('onboardingGenre');
        expect(globalDocument.customizedPaths).toEqual(['enabled', 'onboardingGenre']);
    });

    it('serializes concurrent field commits without dropping customization paths', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().enabled = false;
        getRuntimeSettings().onboardingGenre = 'scifi';
        await Promise.all([saveGlobalFields('enabled'), saveGlobalFields('onboardingGenre')]);
        expect(globalDocument).toMatchObject({
            enabled: false,
            onboardingGenre: 'scifi',
            customizedPaths: ['enabled', 'onboardingGenre'],
        });
    });

    it('routes an explicit mixed field list without writing unrelated state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().enabled = false;
        getRuntimeSettings().routerLastRunAt = 20;
        await saveSettingsFields(['enabled', 'routerLastRunAt']);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(2);
        expect(commits.find(request => request.url.includes('/global/')).body.operations
            .some(operation => operation.path === 'routerLastRunAt')).toBe(false);
        expect(commits.find(request => request.url.includes('/campaign/')).body).toMatchObject({
            component: 'scheduler',
            operations: [{ type: 'set', path: 'routerLastRunAt', value: 20 }],
        });
    });

    it.each(['customFields', 'customSyspromptLibrary', 'gameSystems', 'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'gameCartridges'])
    ('rejects %s through every generic save path before dispatch', async field => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const revision = readStateComponent('global-config', { fields: [] }).revision;
        await expect(saveGlobalFields([field])).rejects.toThrow('owning catalog intent');
        await expect(commitGlobalValues({ [field]: [] }, { expectedRevision: revision })).rejects.toThrow('owning catalog intent');
        await expect(saveSettingsFields(['routerLastRunAt', ` ${field} `])).rejects.toThrow('owning catalog intent');
        expect(() => saveSettingsFieldsDebounced([field], 600)).toThrow('owning catalog intent');
        await flushStateSaves();
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
    });
    it('rejects a mixed campaign/catalog save before committing either side', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().syspromptModules.quests = false;
        getRuntimeSettings().customSyspromptLibrary = [{ baseTag: 'quests', enabled: false }];
        await expect(saveSettingsFields(['syspromptModules', 'customSyspromptLibrary'])).rejects.toThrow('owning catalog intent');
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(0);
    });

    it('persists full-view panel selections without committing a campaign', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().fullViewSections = ['QUESTS'];
        await saveGlobalFields('fullViewSections');
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        expect(commits[0].body.operations).toContainEqual({
            type: 'set', path: 'fullViewSections', value: ['QUESTS'],
        });
    });

    it('commits Map Evolution controls to their separate global and scheduler owners', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().mapEvolutionEnabled = false;
        getRuntimeSettings().mapEvolutionLastFiredBySite = { 'LOC:1': 42 };
        await saveSettingsFields(['mapEvolutionEnabled', 'mapEvolutionLastFiredBySite']);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(2);
        expect(commits.find(request => request.url.includes('/global/')).body.operations)
            .toContainEqual({ type: 'set', path: 'mapEvolutionEnabled', value: false });
        expect(commits.find(request => request.url.includes('/campaign/')).body).toMatchObject({
            chatId: 'chat-uuid', component: 'scheduler',
            operations: [{ type: 'set', path: 'mapEvolutionLastFiredBySite', value: { 'LOC:1': 42 } }],
        });
    });

    it('commits World Progression report settings and timeline to their owning components', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().worldProgressionLocationsPerReport = 5;
        getRuntimeSettings().worldProgressionLastFiredAtMinutes = 123;
        getRuntimeSettings().worldProgressionLastFiredPeriodLabel = '01:02';
        await saveSettingsFields([
            'worldProgressionLocationsPerReport',
            'worldProgressionLastFiredAtMinutes',
            'worldProgressionLastFiredPeriodLabel',
        ]);
        const commits = requests.filter(request => request.url === '/api/multihog/campaign/commit');
        expect(commits).toHaveLength(2);
        expect(commits.find(request => request.body.component === 'campaign-config').body.operations)
            .toContainEqual({ type: 'set', path: 'worldProgressionLocationsPerReport', value: 5 });
        expect(commits.find(request => request.body.component === 'scheduler').body.operations)
            .toContainEqual({ type: 'set', path: 'worldProgressionLastFiredAtMinutes', value: 123 });
        expect(requests.filter(request => request.url === '/api/multihog/global/commit')).toHaveLength(0);
    });

    it('persists CYOA style globally while committing choice behavior to the campaign', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().cyoaConfig.buttonColor = '#abcdef';
        getRuntimeSettings().cyoaConfig.useEmojis = false;
        await saveCampaignFields('cyoaConfig');
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(2);
        const campaign = commits.find(request => request.url.includes('/campaign/'));
        const global = commits.find(request => request.url.includes('/global/'));
        expect(campaign.body.component).toBe('campaign-config');
        expect(campaign.body.operations[0].path).toBe('cyoaConfig');
        expect(campaign.body.operations[0].value.useEmojis).toBe(false);
        expect(campaign.body.operations[0].value).not.toHaveProperty('buttonColor');
        expect(global.body.operations).toContainEqual({
            type: 'set', path: 'cyoaVisualConfig', value: { buttonColor: '#abcdef' },
        });
    });

    it('refuses to persist UI and lore fields through global configuration', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        await expect(saveGlobalFields('trackerCollapsed')).rejects.toThrow('browser-local UI state');
        await expect(saveGlobalFields('activeRouterKeys')).rejects.toThrow('lore scope state');
    });

    it('coalesces debounced field edits and commits the latest value', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        vi.useFakeTimers();
        try {
            getRuntimeSettings().routerMaxActivations = 3;
            const first = saveSettingsFieldsDebounced(['routerMaxActivations']);
            getRuntimeSettings().routerMaxActivations = 8;
            const second = saveSettingsFieldsDebounced(['routerMaxActivations']);
            await vi.advanceTimersByTimeAsync(599);
            expect(requests.filter(request => request.url === '/api/multihog/global/commit')).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(1);
            await Promise.all([first, second]);
            const commits = requests.filter(request => request.url === '/api/multihog/global/commit');
            expect(commits).toHaveLength(1);
            expect(commits[0].body.operations).toContainEqual({ type: 'set', path: 'routerMaxActivations', value: 8 });
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not overwrite a newer live value while draining an older captured edit', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().routerMaxActivations = 3;
        const pending = saveSettingsFieldsDebounced(['routerMaxActivations'], 60_000);
        getRuntimeSettings().routerMaxActivations = 8;
        await flushStateSaves();
        await pending;
        expect(globalDocument.routerMaxActivations).toBe(3);
        expect(getRuntimeSettings().routerMaxActivations).toBe(8);
    });

    it('replaces a queued prompt draft with an immediate reset of the same field', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().mapEvolutionSystemPrompt = 'draft prompt';
        const draft = saveSettingsFieldsDebounced(['mapEvolutionSystemPrompt'], 60_000);
        getRuntimeSettings().mapEvolutionSystemPrompt = 'reset prompt';
        const reset = saveSettingsFieldsDebounced(['mapEvolutionSystemPrompt'], 0);
        await Promise.all([draft, reset]);
        const commits = requests.filter(request => request.url === '/api/multihog/global/commit');
        expect(commits).toHaveLength(1);
        expect(commits[0].body.operations).toContainEqual({
            type: 'set', path: 'mapEvolutionSystemPrompt', value: 'reset prompt',
        });
        expect(getRuntimeSettings().mapEvolutionSystemPrompt).toBe('reset prompt');
    });

    it('resets every Lorebook Agent prompt field without saving a queued draft', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.routerSystemPromptTemplate = 'unsaved draft';
        const draft = saveSettingsFieldsDebounced(['routerSystemPromptTemplate'], 60_000);
        resetLorebookPromptTemplates(settings, 'agent');
        const expected = settings.routerSystemPromptTemplate;
        const reset = saveSettingsFieldsDebounced(lorebookPromptTemplateKeys('agent'), 0);
        await Promise.all([draft, reset]);
        const commits = requests.filter(request => request.url === '/api/multihog/global/commit');
        expect(commits).toHaveLength(1);
        expect(commits[0].body.operations).not.toContainEqual({
            type: 'set', path: 'routerSystemPromptTemplate', value: 'unsaved draft',
        });
        expect(getRuntimeSettings().routerSystemPromptTemplate).toBe(expected);
        expect(commits[0].body.operations.some(operation => operation.value === 'unsaved draft')).toBe(false);
    });

    it('commits a derived d100 mode with its RNG toggle only', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.rngToolD100 = true;
        settings.diceD100Mode = true;
        await saveSettingsFieldsDebounced(['rngToolD100', 'diceD100Mode'], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toContain('rngToolD100');
        expect(paths).toContain('diceD100Mode');
        expect(paths).not.toContain('currentMemo');
        expect(paths).not.toContain('routerSystemPromptTemplate');
    });

    it('stores panel background media before committing only its file reference', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const image = 'data:image/png;base64,dGVzdA==';
        getRuntimeSettings().panelBgImage = image;
        await saveSettingsFields(['panelBgImage']);
        expect(requests.map(request => request.url)).toEqual([
            '/api/multihog/bootstrap', '/api/worldinfo/scope/get',
            '/api/multihog/media/store', '/api/multihog/global/commit',
        ]);
        expect(globalDocument.panelBgImage).toBe('/user/files/multihog-map-test.png');
        expect(getRuntimeSettings().panelBgImage).toBe('/user/files/multihog-map-test.png');
        expect(requests.at(-1).body.operations).not.toContainEqual({
            type: 'set', path: 'panelBgImage', value: image,
        });
    });

    it('saves real-time location-image settings without unrelated portrait state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.portraitAutoGenerateSceneView = true;
        settings.portraitAutoGenerateLocations = false;
        settings.portraitRegenerateVisitedLocations = true;
        settings.locationImages = true;
        settings.portraitLocationIncludePresentNpcs = true;
        await saveSettingsFieldsDebounced([
            'portraitAutoGenerateSceneView', 'portraitAutoGenerateLocations', 'portraitRegenerateVisitedLocations',
            'locationImages', 'portraitLocationIncludePresentNpcs', 'portraitLocationSystemPrompt',
        ], 0);
        const commits = requests.filter(request => request.url === '/api/multihog/global/commit');
        expect(commits).toHaveLength(1);
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toContain('portraitAutoGenerateSceneView');
        expect(paths).toContain('portraitRegenerateVisitedLocations');
        expect(paths).not.toContain('customPortraits');
        expect(paths).not.toContain('currentMemo');
    });

    it('commits only edited State Tracker prompt fields to campaign configuration', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.systemPromptTemplate = 'Custom state prompt';
        settings.userPromptSuffix = 'Custom suffix';
        await saveSettingsFieldsDebounced(['systemPromptTemplate', 'userPromptSuffix'], 0);
        expect(requests.at(-1)).toMatchObject({
            url: '/api/multihog/campaign/commit',
            body: { chatId: 'chat-uuid', component: 'campaign-config', operations: [
                { type: 'set', path: 'systemPromptTemplate', value: 'Custom state prompt' },
                { type: 'set', path: 'userPromptSuffix', value: 'Custom suffix' },
            ] },
        });
        expect(requests.filter(request => request.url === '/api/multihog/global/commit')).toHaveLength(0);
    });

    it('commits a portrait prompt preset as one field-owned global write', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.portraitNpcSystemPrompt = 'NPC art';
        settings.portraitCharacterSystemPrompt = 'Party art';
        settings.portraitLocationSystemPrompt = 'Location art';
        settings.portraitLocationIncludePresentNpcs = true;
        settings.portraitPromptWordTarget = 250;
        settings.activePortraitPromptPresetId = 'user:Test';
        await saveSettingsFieldsDebounced([
            'portraitNpcSystemPrompt', 'portraitCharacterSystemPrompt', 'portraitLocationSystemPrompt',
            'portraitLocationIncludePresentNpcs', 'portraitPromptWordTarget', 'activePortraitPromptPresetId',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        expect(commits[0].body.operations.map(operation => operation.path)
            .filter(path => !['customizedPaths', 'factoryVersion'].includes(path)).sort()).toEqual([
            'portraitNpcSystemPrompt', 'portraitCharacterSystemPrompt', 'portraitLocationSystemPrompt',
            'portraitLocationIncludePresentNpcs', 'portraitPromptWordTarget', 'activePortraitPromptPresetId',
        ].sort());
    });

    it('coalesces connection edits across forms without a full settings snapshot', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.connectionProfileId = 'http://localhost:11435';
        settings.portraitConnectionProfileId = 'portrait-model';
        settings.worldCompletionPresetId = 'world-preset';
        settings.gameSystemWizardConnectionProfileId = 'wizard-model';
        const save = saveSettingsFieldsDebounced([
            'connectionProfileId', 'portraitConnectionProfileId', 'worldCompletionPresetId', 'gameSystemWizardConnectionProfileId',
        ], 600);
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
        await flushStateSaves();
        await save;
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toEqual(expect.arrayContaining([
            'connectionProfileId', 'portraitConnectionProfileId', 'worldCompletionPresetId', 'gameSystemWizardConnectionProfileId',
        ]));
        expect(paths).not.toContain('currentMemo');
        expect(paths).not.toContain('portraitNpcSystemPrompt');
    });

    it('commits shared Companion and map-agent connection fields without campaign state', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.adventureCompanionConnectionProfileId = 'companion-profile';
        settings.mapArchitectConnectionProfileId = 'http://localhost:9090';
        settings.mapRuntimeConnectionProfileId = 'map-runtime-model';
        settings.mapEvolutionCompletionPresetId = 'evolution-preset';
        await saveSettingsFieldsDebounced([
            'adventureCompanionConnectionProfileId', 'mapArchitectConnectionProfileId',
            'mapRuntimeConnectionProfileId', 'mapEvolutionCompletionPresetId',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toEqual(expect.arrayContaining([
            'adventureCompanionConnectionProfileId', 'mapArchitectConnectionProfileId',
            'mapRuntimeConnectionProfileId', 'mapEvolutionCompletionPresetId',
        ]));
        expect(paths).not.toContain('currentMemo');
        expect(paths).not.toContain('mapArchitectDirectPrompt');
    });

    it('keeps Narrator and Lorebook Agent routing edits in global configuration', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.connectionProfileId = 'narrator-profile';
        settings.completionPresetId = 'narrator-preset';
        settings.routerConnectionSource = 'profile';
        settings.routerConnectionProfileId = 'agent-profile';
        settings.routerCompletionPresetId = 'agent-preset';
        await saveSettingsFieldsDebounced([
            'connectionProfileId', 'completionPresetId', 'routerConnectionSource',
            'routerConnectionProfileId', 'routerCompletionPresetId',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toEqual(expect.arrayContaining([
            'connectionProfileId', 'completionPresetId', 'routerConnectionSource',
            'routerConnectionProfileId', 'routerCompletionPresetId',
        ]));
        expect(paths).not.toContain('currentMemo');
        expect(paths).not.toContain('activeRouterKeys');
    });

    it('coalesces layout and font edits without rewriting campaign state or themes', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.panelLayoutMode = 'tabs';
        settings.fontSize = 17;
        settings.agentFontSize = 16;
        const save = saveSettingsFieldsDebounced(['panelLayoutMode', 'fontSize', 'agentFontSize'], 600);
        await flushStateSaves();
        await save;
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(1);
        expect(commits[0].url).toBe('/api/multihog/global/commit');
        const paths = commits[0].body.operations.map(operation => operation.path);
        expect(paths).toEqual(expect.arrayContaining(['panelLayoutMode', 'fontSize', 'agentFontSize']));
        expect(paths).not.toContain('currentMemo');
        expect(paths).not.toContain('savedThemes');
    });

    it('routes map control edits to global, map, and scheduler authorities without snapshots', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.mapUpdaterEnabled = false;
        settings.mapEvolutionSelectedSiteIds = ['Old Ward'];
        settings.mapEvolutionLastFiredBySite = { 'Old Ward': 'Day 2, 08:00' };
        await saveSettingsFieldsDebounced([
            'mapUpdaterEnabled', 'mapEvolutionSelectedSiteIds', 'mapEvolutionLastFiredBySite',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(3);
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/global/commit',
            body: expect.objectContaining({
                operations: expect.arrayContaining([{ type: 'set', path: 'mapUpdaterEnabled', value: false }]),
            }),
        }));
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/campaign/commit',
            body: expect.objectContaining({
                chatId: 'chat-uuid', component: 'map',
                operations: [{ type: 'set', path: 'mapEvolutionSelectedSiteIds', value: ['Old Ward'] }],
            }),
        }));
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/campaign/commit',
            body: expect.objectContaining({
                chatId: 'chat-uuid', component: 'scheduler',
                operations: [{ type: 'set', path: 'mapEvolutionLastFiredBySite', value: { 'Old Ward': 'Day 2, 08:00' } }],
            }),
        }));
    });

    it('routes State Tracker controls and World Progression timeline to their separate authorities', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.lookbackSinceLastUser = false;
        settings.trackerHistoryCount = 3;
        settings.worldProgressionLastFiredAtMinutes = 120;
        settings.worldProgressionLastFiredPeriodLabel = 'Day 1, 02:00 AM';
        await saveSettingsFieldsDebounced([
            'lookbackSinceLastUser', 'trackerHistoryCount',
            'worldProgressionLastFiredAtMinutes', 'worldProgressionLastFiredPeriodLabel',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(2);
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/global/commit',
            body: expect.objectContaining({ operations: expect.arrayContaining([
                { type: 'set', path: 'lookbackSinceLastUser', value: false },
                { type: 'set', path: 'trackerHistoryCount', value: 3 },
            ]) }),
        }));
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/campaign/commit',
            body: expect.objectContaining({
                chatId: 'chat-uuid', component: 'scheduler',
                operations: expect.arrayContaining([
                    { type: 'set', path: 'worldProgressionLastFiredAtMinutes', value: 120 },
                    { type: 'set', path: 'worldProgressionLastFiredPeriodLabel', value: 'Day 1, 02:00 AM' },
                ]),
            }),
        }));
    });

    it('routes Lorebook Agent cadence and injection edits without a full campaign snapshot', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.routerMaxActivations = 9;
        settings.routerDefaultDepth = 7;
        settings.loreInjectionDepth = 6;
        await saveSettingsFieldsDebounced([
            'routerMaxActivations', 'routerDefaultDepth', 'loreInjectionDepth',
        ], 0);
        const commits = requests.filter(request => request.url.endsWith('/commit'));
        expect(commits).toHaveLength(2);
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/global/commit',
            body: expect.objectContaining({ operations: expect.arrayContaining([
                { type: 'set', path: 'routerMaxActivations', value: 9 },
            ]) }),
        }));
        expect(commits).toContainEqual(expect.objectContaining({
            url: '/api/multihog/campaign/commit',
            body: expect.objectContaining({
                chatId: 'chat-uuid', component: 'campaign-config',
                operations: expect.arrayContaining([
                    { type: 'set', path: 'routerDefaultDepth', value: 7 },
                    { type: 'set', path: 'loreInjectionDepth', value: 6 },
                ]),
            }),
        }));
    });

    it('rejects a mixed invalid debounce request without staging its valid fields', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().routerLookback = 9;
        expect(() => saveSettingsFieldsDebounced(['routerLookback', 'notASetting']))
            .toThrow('No global configuration field named notASetting.');
        await flushStateSaves();
        expect(requests.filter(request => request.url.endsWith('/commit'))).toHaveLength(0);
    });

    it('flushes a debounced field save before the delay elapses', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().routerLookback = 9;
        const pending = saveSettingsFieldsDebounced(['routerLookback']);
        await flushStateSaves();
        await pending;
        const commits = requests.filter(request => request.url === '/api/multihog/campaign/commit');
        expect(commits).toHaveLength(1);
        expect(commits[0].body).toMatchObject({
            chatId: 'chat-uuid',
            component: 'campaign-config',
            operations: [{ type: 'set', path: 'routerLookback', value: 9 }],
        });
    });

    it('does not write a debounced campaign field onto a campaign that became active later', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-a' });
        getRuntimeSettings().routerLookback = 9;
        const pending = saveSettingsFieldsDebounced(['routerLookback'], 60_000);
        await initializeSqliteStateStore({ chatId: 'chat-b' });
        await expect(flushStateSaves()).rejects.toThrow('campaign changed');
        await expect(pending).rejects.toThrow('campaign changed');
        expect(getRuntimeSettings().routerLookback).not.toBe(9);
        expect(requests.filter(request => request.url === '/api/multihog/campaign/commit'
            && request.body?.chatId === 'chat-b'
            && request.body.operations?.some(operation => operation.path === 'routerLookback'))).toHaveLength(0);
        expect(getStateStoreStatus().unsafe).toBe(true);
        await initializeSqliteStateStore({ chatId: 'chat-a' });
        await flushStateSaves();
    });

    it('fails closed after an uncertain debounced write instead of replaying it automatically', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        let writesBlocked = false;
        appStateClient.beginWrite.mockImplementation(() => {
            if (writesBlocked) throw new Error('Writes are blocked until reload.');
        });
        appStateClient.failWrite.mockImplementation(() => { writesBlocked = true; });
        const original = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url === '/api/multihog/global/commit') {
                return new Response(JSON.stringify({ error: 'disk full' }), {
                    status: 500, headers: { 'Content-Type': 'application/json' },
                });
            }
            return original(url, body);
        });
        getRuntimeSettings().enabled = false;
        await expect(saveSettingsFieldsDebounced(['enabled'], 0)).rejects.toThrow('disk full');
        expect(getStateStoreStatus().unsafe).toBe(true);
        expect(globalDocument.enabled).toBeUndefined();
        appStateClient.post.mockImplementation(original);
        await expect(flushStateSaves()).rejects.toThrow('Writes are blocked until reload.');
        expect(globalDocument.enabled).toBeUndefined();
        expect(getStateStoreStatus().unsafe).toBe(true);
    });

    it('blocks subsequent owned writes after a revision conflict until explicit bootstrap', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        appStateClient.post.mockImplementation(async (url, body) => url.endsWith('/commit')
            ? new Response(JSON.stringify({ code: 'REVISION_CONFLICT' }), { status: 409 }) : originalPost(url, body));
        getRuntimeSettings().routerLastRunAt = 20;
        await expect(saveCampaignFields('routerLastRunAt')).rejects.toThrow('another tab');
        appStateClient.post.mockImplementation(originalPost);
        getRuntimeSettings().enabled = false;
        await expect(saveGlobalFields('enabled')).rejects.toThrow('another tab');
        expect(globalDocument.enabled).toBeUndefined();
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        getRuntimeSettings().enabled = false;
        await saveGlobalFields('enabled');
        expect(globalDocument.enabled).toBe(false);
    });

    it('captures owned global fields before a media upload yields', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const originalPost = appStateClient.post.getMockImplementation();
        let release;
        appStateClient.post.mockImplementation(async (url, body) => {
            if (url === '/api/multihog/media/store') await new Promise(resolve => { release = resolve; });
            return originalPost(url, body);
        });
        const settings = getRuntimeSettings();
        settings.panelBgImage = 'data:image/png;base64,b2xk';
        settings.npcMajorWords = 111;
        const saving = saveGlobalFields(['panelBgImage', 'npcMajorWords']);
        settings.panelBgImage = 'data:image/png;base64,bmV3';
        settings.npcMajorWords = 222;
        release();
        await saving;
        expect(globalDocument.npcMajorWords).toBe(111);
        expect(globalDocument.panelBgImage).toBe('/user/files/multihog-map-test.png');
        expect(settings.panelBgImage).toBe('data:image/png;base64,bmV3');
        expect(settings.npcMajorWords).toBe(222);
    });

    it('does not read or commit unrelated theme presets when saving one theme', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.mapTheme = { backgroundImage: '/user/files/theme.png' };
        Object.defineProperty(settings, 'savedMapThemePresets', { configurable: true, get() { throw new Error('Unowned read'); } });
        try {
            await saveGlobalFields(['mapTheme']);
            expect(requests.at(-1).body.operations.some(operation => operation.path === 'savedMapThemePresets')).toBe(false);
        } finally {
            delete settings.savedMapThemePresets;
        }
    });

    it('does not synthesize campaign activation from a generic catalog field save', async () => {
        await initializeSqliteStateStore({ chatId: 'chat-uuid' });
        const settings = getRuntimeSettings();
        settings.customFields = [{ tag: 'SANITY', label: 'Sanity', enabled: true, scope: 'chat' }];
        const setupBefore = structuredClone(settings.setup);
        await expect(saveSettingsFields(['customFields'])).rejects.toThrow('owning catalog intent');
        const setupCommit = requests.find(request => request.url === '/api/multihog/campaign/commit'
            && request.body.component === 'campaign-config');
        expect(setupCommit).toBeUndefined();
        expect(settings.setup).toEqual(setupBefore);
    });
    it('does not mutate setup while staging a debounced catalog field', async () => {
        vi.useFakeTimers();
        try {
            await initializeSqliteStateStore({ chatId: 'chat-uuid' });
            const settings = getRuntimeSettings();
            settings.customFields = [{ tag: 'SANITY', enabled: true, scope: 'chat' }];
            const setup = structuredClone(settings.setup);
            expect(() => saveSettingsFieldsDebounced(['customFields'], 600)).toThrow('owning catalog intent');
            expect(settings.setup).toEqual(setup);
            await flushStateSaves();
            expect(requests.filter(request => request.url === '/api/multihog/campaign/commit')).toHaveLength(0);
        } finally { vi.useRealTimers(); }
    });
});

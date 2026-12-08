import { beforeEach, describe, expect, it, vi } from 'vitest';
const service = vi.hoisted(() => ({ post: vi.fn(), beginWrite: vi.fn(), finishWrite: vi.fn(), failWrite: vi.fn(), markMultihogLoaded: vi.fn() }));
vi.mock('../../../app-state-client.js', () => ({ appStateClient: service }));

describe('atomic acknowledged Game System approval client', () => {
    let store, global, campaign, tracker, posted;
    const json = body => new Response(JSON.stringify(body), { status: 200 });
    beforeEach(async () => {
        vi.resetModules(); vi.resetAllMocks();
        global = { revision: 4, value: {} }; campaign = { revision: 2, value: {} }; tracker = { revision: 0, value: {} }; posted = [];
        service.post.mockImplementation(async (url, body) => {
            if (url === '/api/multihog/bootstrap') return json({ global: structuredClone(global), campaign: body.chatId ? { 'campaign-config': structuredClone(campaign), tracker: structuredClone(tracker) } : {} });
            if (url === '/api/worldinfo/scope/get') return json({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } });
            if (url === '/api/multihog/game-systems/approve') {
                posted.push(structuredClone(body));
                global = { revision: 5, value: { gameSystems: [{ id: 'acknowledged-system', name: body.draft.name }] } };
                campaign = { revision: 3, value: { setup: { gameSystemStates: { 'acknowledged-system': true } } } };
                return json({ ok: true, chatId: body.chatId, systemId: 'acknowledged-system', revisions: { 'global-config': 5, 'campaign-config': 3 } });
            }
            if (url === '/api/multihog/game-systems/commit') {
                posted.push(structuredClone(body));
                campaign = { revision: 3, value: { setup: { gameSystemStates: { 'existing-system': false } } } };
                return json({ ok: true, chatId: body.chatId, systemId: body.operation.systemId, revisions: { 'global-config': 4, 'campaign-config': 3 } });
            }
            if (url === '/api/multihog/control-room/commit') {
                posted.push(structuredClone(body));
                campaign = { revision: 3, value: { syspromptModules: { loot: false } } };
                return json({ ok: true, chatId: body.chatId, revisions: { 'global-config': 4, 'campaign-config': 3 } });
            }
            if (url === '/api/multihog/custom-fields/approve') {
                posted.push(structuredClone(body));
                const fieldId = 'e0c9ee79-f0ed-4da4-8d81-d68698903dc7';
                global = { revision: 5, value: { customFields: [{ ...body.field, id: fieldId }] } };
                campaign = { revision: 3, value: { setup: { customFieldStates: { [body.field.tag]: true } } } };
                return json({ ok: true, chatId: body.chatId, fieldId, fieldTag: body.field.tag,
                    revisions: { 'global-config': 5, 'campaign-config': 3 } });
            }
            if (url === '/api/multihog/custom-modules/commit') {
                posted.push(structuredClone(body));
                const id = 'e0c9ee79-f0ed-4da4-8d81-d68698903dc7';
                global = { revision: 5, value: { trackerModuleDatabase: [{ id, ...body.operations[0].field }] } };
                campaign = { revision: 3, value: { setup: { customFieldStates: { COURAGE: true } } } };
                return json({ ok: true, chatId: body.chatId, created: [{ id, tag: body.operations[0].field.tag }],
                    affectedModuleIds: [id], revisions: { 'global-config': 5, 'campaign-config': 3 } });
            }
            if (url === '/api/multihog/custom-modules/clear') {
                posted.push(structuredClone(body));
                global = { revision: 5, value: { trackerModuleDatabase: [] } };
                campaign = { revision: 3, value: { setup: { customFieldStates: {} } } };
                tracker = { revision: 1, value: { currentMemo: 'Kept committed memo' } };
                return json({ ok: true, chatId: body.chatId, created: [], affectedModuleIds: body.moduleIds,
                    revisions: { 'global-config': 5, 'campaign-config': 3, tracker: 1 } });
            }
            throw new Error(`Unexpected request: ${url}`);
        });
        store = await import('../src/state/sqlite-state-store.js');
        await store.initializeSqliteStateStore({ chatId: 'original' });
    });
    const context = () => ({ chat: { chatId: 'original', revision: 8 }, globalView: { revision: 4 }, campaignView: { revision: 2 } });
    it.each(['control-room/commit', 'skeleton/sources/commit'])('a missing chat in %s leaves editors and navigation available', async route => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === `/api/multihog/${route}`
            ? Promise.resolve(new Response(JSON.stringify({ error: 'Chat not found.', code: 'CHAT_NOT_FOUND' }), { status: 404 }))
            : original(url, body));
        const operations = [{ type: 'section-enabled', key: 'base:loot', enabled: false }];
        const save = route.startsWith('control-room')
            ? store.commitControlRoomValues(operations, { context: context(), mutationId: 'missing-chat' })
            : store.commitSkeletonSources({ chatId: 'original', mutationId: 'missing-chat' });
        await expect(save).rejects.toMatchObject({ status: 404, code: 'CHAT_NOT_FOUND' });
        expect(service.failWrite).not.toHaveBeenCalled();
        expect(service.finishWrite).toHaveBeenCalledWith({ mutationId: 'missing-chat' });
        expect(store.getStateStoreStatus().unsafe).toBe(false);
        await store.flushStateSaves();
        await store.ensureDatabaseCampaignLoaded('another');
        service.post.mockImplementation(original);
        await expect(store.commitControlRoomValues(operations, { context: { ...context(), chat: { chatId: 'another', revision: 1 } },
            mutationId: 'new-review' })).resolves.toMatchObject({ ok: true, chatId: 'another' });
    });
    it('the registered theme picker drain commits without recursively draining itself', async () => {
        const original = service.post.getMockImplementation(), operation = { type: 'patch', values: { accent: '#123456' } };
        service.post.mockImplementation((url, body) => {
            if (url !== '/api/multihog/map-theme/commit') return original(url, body);
            posted.push(structuredClone(body));
            global = { revision: 5, value: { mapTheme: { accent: '#123456' }, activeMapThemePresetId: '' } };
            return Promise.resolve(json({ ok: true, type: 'patch', presetId: '', chatId: 'original', revisions: { 'global-config': 5, 'campaign-config': 2 } }));
        });
        const unregister = store.registerStateSaveDrain(async () => {
            await store.commitMapThemeValue(operation, { context: context(), mutationId: 'picker-drain' }); unregister();
        });
        await store.flushStateSaves();
        expect(posted).toEqual([{ operation, chatId: 'original', expectedChatRevision: 8, expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'picker-drain' }]);
        expect(store.readStateComponent('global-config', { fields: ['mapTheme'] }).value.mapTheme.accent).toBe('#123456');
    });
    it('a theme request queued before a same-chat reload respects the captured view signal', async () => {
        const fence = new AbortController();
        const saving = store.commitMapThemeValue({ type: 'patch', values: { accent: '#123456' } }, { context: { ...context(), viewSignal: fence.signal }, mutationId: 'old-view' });
        fence.abort(); await expect(saving).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(service.post.mock.calls.some(([url]) => url === '/api/multihog/map-theme/commit')).toBe(false);
    });
    it('CYOA retries an uncertain composite receipt and adopts both canonical authorities once', async () => {
        const original = service.post.getMockImplementation(), operation = { type: 'settings', values: { buttonColor: '#112233', useXmlTag: false } };
        let lost = true, committed = 0;
        service.post.mockImplementation((url, body) => {
            if (url !== '/api/multihog/cyoa/commit') return original(url, body);
            posted.push(structuredClone(body));
            if (!committed) { committed++; global = { revision: 5, value: { cyoaVisualConfig: { buttonColor: '#112233' } } }; campaign = { revision: 3, value: { cyoaConfig: { useXmlTag: false } } }; }
            if (lost) { lost = false; return Promise.reject(new Error('lost acknowledgement')); }
            return Promise.resolve(json({ ok: true, type: 'settings', chatId: 'original', chatRevision: 8, revisions: { 'global-config': 5, 'campaign-config': 3 } }));
        });
        const options = { context: context(), mutationId: 'cyoa-retry' };
        await expect(store.commitCyoaConfigurationValue(operation, options)).rejects.toThrow('lost acknowledgement');
        await store.commitCyoaConfigurationValue(operation, options);
        expect(posted[1]).toEqual(posted[0]); expect(committed).toBe(1);
        expect(store.readStateComponent('global-config', { fields: ['cyoaVisualConfig'] }).value.cyoaVisualConfig).toEqual({ buttonColor: '#112233' });
        expect(store.readStateComponent('campaign-config', { fields: ['cyoaConfig'] }).value.cyoaConfig).toEqual({ useXmlTag: false });
    });
    it('a substituted CYOA acknowledgement blocks adoption and further writes', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/cyoa/commit'
            ? Promise.resolve(json({ ok: true, type: 'settings', chatId: 'foreign', chatRevision: 8, revisions: { 'global-config': 4, 'campaign-config': 3 } })) : original(url, body));
        await expect(store.commitCyoaConfigurationValue({ type: 'settings', values: { useXmlTag: false } }, { context: context(), mutationId: 'cyoa-forged' }))
            .rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
        await expect(store.commitGlobalValues({ debugMode: true }, { expectedRevision: 4 })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('cartridge library operations send no configuration and publish the refreshed canonical record', async () => {
        const original = service.post.getMockImplementation(), id = '5568a559-814e-426d-a1fb-079d2f19650d';
        service.post.mockImplementation((url, body) => {
            if (url !== '/api/multihog/cartridges/commit') return original(url, body);
            posted.push(structuredClone(body));
            global = { revision: 5, value: { gameCartridges: [{ id, name: 'Canonical', payload: {} }] } };
            return Promise.resolve(json({ ok: true, chatId: body.chatId, cartridgeId: id, cartridge: { id, name: 'Response preview' },
                revisions: { 'global-config': 5, 'campaign-config': 2 } }));
        });
        const result = await store.commitCartridgeValues({ type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } },
            { context: context(), mutationId: 'library-create' });
        expect(result.cartridge.name).toBe('Canonical');
        expect(posted).toEqual([{ operation: { type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } }, chatId: 'original',
            expectedChatRevision: 8, expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'library-create' }]);
    });
    it('an acknowledged library mutation absent from the refreshed authority blocks further writes', async () => {
        const original = service.post.getMockImplementation(), id = '5568a559-814e-426d-a1fb-079d2f19650d';
        service.post.mockImplementation((url, body) => {
            if (url !== '/api/multihog/cartridges/commit') return original(url, body);
            global = { revision: 5, value: { gameCartridges: [] } };
            return Promise.resolve(json({ ok: true, chatId: body.chatId, cartridgeId: id, cartridge: { id },
                revisions: { 'global-config': 5, 'campaign-config': 2 } }));
        });
        await expect(store.commitCartridgeValues({ type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } },
            { context: context(), mutationId: 'library-create' })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
        await expect(store.commitGlobalValues({ debugMode: true }, { expectedRevision: 5 })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('cartridge loading sends only stored identity and groups, then installs acknowledged components', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => {
            if (url !== '/api/multihog/cartridges/load') return original(url, body);
            posted.push(structuredClone(body));
            global = { revision: 5, value: {} }; campaign = { revision: 3, value: { narrativePacing: 'downtime' } };
            return Promise.resolve(json({ ok: true, chatId: body.chatId, cartridgeId: body.cartridgeId, groups: body.groups,
                revisions: { 'global-config': 5, 'campaign-config': 3 } }));
        });
        await store.loadCartridgeValues('stored', ['stateTracker'], { context: context(), mutationId: 'load' });
        expect(posted).toEqual([{ cartridgeId: 'stored', groups: ['stateTracker'], chatId: 'original',
            expectedChatRevision: 8, expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'load' }]);
        expect(store.readStateComponent('campaign-config', { fields: ['narrativePacing'] }).value.narrativePacing).toBe('downtime');
    });
    it('a rejected cartridge load leaves the settings queue available for another action', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/cartridges/load'
            ? Promise.resolve(new Response(JSON.stringify({ error: 'Invalid cartridge.', code: 'INVALID_CARTRIDGE_LOAD' }), { status: 400 }))
            : original(url, body));
        await expect(store.loadCartridgeValues('stored', ['cyoa'], { context: context(), mutationId: 'invalid-load' }))
            .rejects.toMatchObject({ code: 'INVALID_CARTRIDGE_LOAD', status: 400 });
        expect(service.finishWrite).toHaveBeenCalledWith({ mutationId: 'invalid-load' });
        expect(service.failWrite).not.toHaveBeenCalled();
        await expect(store.flushStateSaves()).resolves.toBeUndefined();
    });
    it('a forged cartridge acknowledgement blocks further writes', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/cartridges/load'
            ? Promise.resolve(json({ ok: true, chatId: 'wrong', cartridgeId: body.cartridgeId, groups: body.groups,
                revisions: { 'global-config': 5, 'campaign-config': 3 } })) : original(url, body));
        await expect(store.loadCartridgeValues('stored', ['cyoa'], { context: context(), mutationId: 'forged-load' }))
            .rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
        await expect(store.commitGlobalValues({ debugMode: true }, { expectedRevision: 4 })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('bulk clearing sends inspected tracker revision and no browser memo snapshot', async () => {
        const moduleIds = ['e0c9ee79-f0ed-4da4-8d81-d68698903dc7'];
        await store.clearCustomModuleValues(moduleIds, { context: { ...context(), trackerView: { revision: 0 } }, mutationId: 'clear-modules' });
        expect(posted).toEqual([{ moduleIds, expectedTrackerRevision: 0, chatId: 'original', expectedChatRevision: 8,
            expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'clear-modules' }]);
        expect(store.readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo).toBe('Kept committed memo');
    });
    it('an older refreshed view cannot claim successful clearing', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation(async (url, body) => {
            const response = await original(url, body);
            if (url === '/api/multihog/custom-modules/clear') tracker.revision = 0;
            return response;
        });
        await expect(store.clearCustomModuleValues(['e0c9ee79-f0ed-4da4-8d81-d68698903dc7'],
            { context: { ...context(), trackerView: { revision: 0 } } })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('manual module approval uses strict operations and validates created UUID acknowledgements', async () => {
        const operations = [{ type: 'create', field: { tag: 'COURAGE', label: 'Courage' }, enabled: true, scope: 'chat' }];
        const result = await store.commitCustomModuleValues(operations, { context: context(), mutationId: 'manual-module' });
        expect(result.created[0].tag).toBe('COURAGE');
        expect(posted[0]).toEqual({ operations, chatId: 'original', expectedChatRevision: 8,
            expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'manual-module' });
        expect(store.readStateComponent('global-config', { fields: ['trackerModuleDatabase'] }).value.trackerModuleDatabase[0].tag).toBe('COURAGE');
    });
    it('manual module acknowledgement cannot substitute a target or omit affected UUIDs', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/custom-modules/commit'
            ? json({ ok: true, chatId: 'other', created: [], affectedModuleIds: [], revisions: { 'global-config': 5, 'campaign-config': 3 } }) : original(url, body));
        await expect(store.commitCustomModuleValues([{ type: 'delete', moduleId: 'e0c9ee79-f0ed-4da4-8d81-d68698903dc7' }], { context: context() }))
            .rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
        await expect(store.commitGlobalValues({ debugMode: true }, { expectedRevision: 4 })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('custom-field approval sends a strict captured intent and installs only acknowledged values', async () => {
        const field = { tag: 'COURAGE', label: 'Courage' };
        const pending = store.approveCustomFieldValue(field, { context: context(), mutationId: 'custom-field' });
        field.label = 'Later edit';
        const result = await pending;
        expect(result.fieldTag).toBe('COURAGE');
        expect(posted).toEqual([{ field: { tag: 'COURAGE', label: 'Courage' }, chatId: 'original',
            expectedChatRevision: 8, expectedGlobalRevision: 4, expectedCampaignRevision: 2, mutationId: 'custom-field' }]);
        expect(store.readStateComponent('global-config', { fields: ['customFields'] }).value.customFields[0].label).toBe('Courage');
        expect(store.readStateComponent('campaign-config', { fields: ['setup'] }).value.setup.customFieldStates.COURAGE).toBe(true);
    });
    it('aborted reviewed custom-field contexts never dispatch', async () => {
        const abort = new AbortController(); abort.abort();
        await expect(store.approveCustomFieldValue({ tag: 'COURAGE' }, { context: { ...context(), viewSignal: abort.signal } }))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(posted).toEqual([]);
    });
    it('a forged custom-field acknowledgement blocks subsequent writes', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/custom-fields/approve'
            ? json({ chatId: 'other', fieldId: 'not-an-id', fieldTag: body.field.tag, revisions: { 'global-config': 5 } }) : original(url, body));
        await expect(store.approveCustomFieldValue({ tag: 'COURAGE' }, { context: context() }))
            .rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
        await expect(store.commitGlobalValues({ debugMode: true }, { expectedRevision: 4 })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    });
    it('does not expose definitions or activation before acknowledgement; one request carries both revisions', async () => {
        const original = service.post.getMockImplementation(); let release;
        service.post.mockImplementation((url, body) => url === '/api/multihog/game-systems/approve'
            ? new Promise(resolve => { release = () => resolve(original(url, body)); }) : original(url, body));
        const draft = { name: 'Reviewed draft' };
        const pending = store.approveGameSystemValues(draft, { context: context(), mutationId: 'approve' });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        draft.name = 'Later editor mutation';
        expect(store.readStateComponent('global-config', { fields: ['gameSystems'] }).value.gameSystems).toEqual([]);
        expect(store.readStateComponent('campaign-config', { fields: ['setup'] }).value.setup?.gameSystemStates || {}).toEqual({});
        release(); await pending;
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ chatId: 'original', expectedChatRevision: 8, expectedGlobalRevision: 4, expectedCampaignRevision: 2,
            mutationId: 'approve', draft: { name: 'Reviewed draft' } });
        expect(store.readStateComponent('global-config', { fields: ['gameSystems'] }).value.gameSystems[0].name).toBe('Reviewed draft');
        expect(store.readStateComponent('campaign-config', { fields: ['setup'] }).value.setup.gameSystemStates['acknowledged-system']).toBe(true);
    });
    it('stale reviewed revisions fail without a write or a mutable-view edit', async () => {
        await expect(store.approveGameSystemValues({ name: 'Stale' }, { context: { ...context(), globalView: { revision: 3 } } }))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(posted).toEqual([]); expect(store.readStateComponent('global-config', { fields: ['gameSystems'] }).value.gameSystems).toEqual([]);
    });
    it('failed acknowledgement never installs a draft into the visible state', async () => {
        const original = service.post.getMockImplementation();
        service.post.mockImplementation((url, body) => url === '/api/multihog/game-systems/approve'
            ? Promise.resolve(new Response(JSON.stringify({ error: 'Injected failure' }), { status: 500 })) : original(url, body));
        await expect(store.approveGameSystemValues({ name: 'Not committed' }, { context: context() })).rejects.toThrow('Injected failure');
        expect(store.readStateComponent('global-config', { fields: ['gameSystems'] }).value.gameSystems).toEqual([]);
        expect(service.finishWrite).not.toHaveBeenCalled();
        expect(service.failWrite).toHaveBeenCalledOnce();
    });
    it('navigation during acknowledgement cannot publish the original activation into the new campaign', async () => {
        const original = service.post.getMockImplementation(); let release;
        service.post.mockImplementation((url, body) => url === '/api/multihog/game-systems/approve'
            ? new Promise(resolve => { release = () => resolve(original(url, body)); }) : original(url, body));
        const pending = store.approveGameSystemValues({ name: 'Original' }, { context: context() });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        await store.initializeSqliteStateStore({ chatId: 'other' }); release();
        expect(await pending).toMatchObject({ detached: true, chatId: 'original' });
        expect(store.readStateComponent('campaign-config', { fields: ['setup'] }).value.setup?.gameSystemStates || {}).toEqual({});
        expect(store.readStateComponent('campaign-config', { fields: [] }).scopeId).toBe('other');
    });
    it('management writes only the immutable target and action, never browser catalog snapshots', async () => {
        const operation = { type: 'enabled', systemId: 'existing-system', enabled: false };
        const pending = store.manageGameSystemValues(operation, { context: context(), mutationId: 'disable' });
        operation.enabled = true;
        await pending;
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ operation: { type: 'enabled', systemId: 'existing-system', enabled: false },
            expectedGlobalRevision: 4, expectedCampaignRevision: 2, expectedChatRevision: 8, mutationId: 'disable' });
        expect(posted[0]).not.toHaveProperty('draft');
        expect(posted[0]).not.toHaveProperty('gameSystems');
        expect(store.readStateComponent('campaign-config', { fields: ['setup'] }).value.setup.gameSystemStates['existing-system']).toBe(false);
    });
    it('Control Room queues typed actions without publishing a draft before acknowledgement', async () => {
        const original = service.post.getMockImplementation(); let release;
        service.post.mockImplementation((url, body) => url === '/api/multihog/control-room/commit'
            ? new Promise(resolve => { release = () => resolve(original(url, body)); }) : original(url, body));
        const operations = [{ type: 'section-enabled', key: 'base:loot', enabled: false }];
        const pending = store.commitControlRoomValues(operations, { context: context(), mutationId: 'control-room' });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        operations[0].enabled = true;
        expect(store.readStateComponent('campaign-config', { fields: ['syspromptModules'] }).value.syspromptModules.loot).toBe(true);
        release(); await pending;
        expect(posted[0].operations).toEqual([{ type: 'section-enabled', key: 'base:loot', enabled: false }]);
        expect(store.readStateComponent('campaign-config', { fields: ['syspromptModules'] }).value.syspromptModules.loot).toBe(false);
    });
});

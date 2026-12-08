import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';
setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../src/multihog/registry.js');
const { closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/multihog.js');

test('Cartridge loading resolves stored data atomically and rejects stale or forged reviews', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'control-room-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        const repo = initializeMultihogRoot(root, { directories, chats });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Control Room', mutationId: 'create' });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async body => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/cartridges/load`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        const stored = repo.commitCartridge({ expectedGlobalRevision: 0, mutationId: 'stored-cartridge',
            operation: { type: 'import', cartridge: { format: 'multihog-game-cartridge', version: 1, name: 'Stored', description: '', icon: 'G',
                payload: { systemPromptTemplate: 'Stored custom extractor', npcRelationshipBars: true } } } });
        const input = { chatId: chat.chatId, expectedChatRevision: chat.revision, expectedGlobalRevision: 1,
            expectedCampaignRevision: 0, mutationId: 'load-stored', cartridgeId: stored.cartridgeId, groups: ['stateTracker', 'characterSheets'] };
        const result = await post(input);
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ok: true, cartridgeId: stored.cartridgeId, chatId: chat.chatId });
        expect(await post(input)).toEqual(result);
        const global = repo.getComponent('global', 'current', 'global-config');
        const campaign = repo.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(campaign.value.systemPromptTemplate).toBe('Stored custom extractor');
        expect(campaign.value.npcRelationshipBars).toBe(true);
        expect((await post({ ...input, mutationId: 'stale' })).status).toBe(409);
        expect((await post({ ...input, mutationId: 'forged', payload: {} })).status).toBe(400);
        expect((await post({ ...input, mutationId: 'unknown', groups: ['unknown'] })).status).toBe(400);
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(global);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(campaign);
        const stock = await post({ ...input, mutationId: 'stock', cartridgeId: '__stock__',
            expectedGlobalRevision: global.revision, expectedCampaignRevision: campaign.revision, groups: ['cyoa'] });
        expect(stock.status).toBe(200);
        const visual = repo.getComponent('global', 'current', 'global-config').value.cyoaVisualConfig;
        const choices = repo.getComponent('campaign', chat.chatId, 'campaign-config').value.cyoaConfig;
        expect(visual.buttonColor).toBeDefined();
        expect(choices.buttonColor).toBeUndefined();
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        const created = repo.commitCustomModules({ chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            mutationId: 'module', operations: [{ type: 'create', scope: 'chat', enabled: true,
                field: { tag: 'COURAGE', label: 'Courage', icon: 'C', prompt: 'Track courage', template: '' } }] });
        expect(created.created).toHaveLength(1);
        repo.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'other-setup', operations: [{ type: 'set', path: 'setup', value: { version: 4, customFieldStates: { COURAGE: { enabled: true } } } },
                { type: 'set', path: 'blockOrder', value: ['COURAGE', 'CHARACTER'] }] });
        const clear = { ...input, cartridgeId: '__stock__', groups: ['gameSystems'], mutationId: 'clear-catalog',
            expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision };
        const beforeGlobal = repo.getComponent('global', 'current', 'global-config');
        const beforeOther = repo.getComponent('campaign', other.chatId, 'campaign-config');
        repo.testHooks.beforeCommit = () => { throw new Error('Injected rollback'); };
        expect((await post(clear)).status).toBe(500);
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(beforeGlobal);
        expect(repo.getComponent('campaign', other.chatId, 'campaign-config')).toEqual(beforeOther);
        delete repo.testHooks.beforeCommit;
        const cleared = await post(clear);
        expect(cleared.status).toBe(200);
        expect(await post(clear)).toEqual(cleared);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase).toBeUndefined();
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.blockOrder || []).not.toContain('COURAGE');
        const foreign = repo.getComponent('campaign', other.chatId, 'campaign-config');
        expect(foreign.value.setup.customFieldStates.COURAGE).toBeUndefined();
        expect(foreign.value.blockOrder).toEqual(['CHARACTER']);

        // Seed the shape already on disk from the timestamp-based prompt editor.
        const legacyId = '1700000000000';
        const legacyGlobal = repo.getComponent('global', 'current', 'global-config');
        const legacyCartridge = legacyGlobal.value.gameCartridges.find(row => row.id === stored.cartridgeId);
        legacyCartridge.payload.customSyspromptLibrary = [{ id: legacyId, scope: 'chat', enabled: true, content: '<custom>Rules</custom>' }];
        legacyCartridge.payload.syspromptSectionOrder = [`lib:${legacyId}`];
        const payload = JSON.stringify(legacyGlobal.value);
        repo.database.prepare("UPDATE multihog_components SET payload = ?, checksum = ? WHERE scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config'")
            .run(payload, createHash('sha256').update(payload).digest('hex'));
        const legacyLoad = await post({ ...input, mutationId: 'load-legacy', groups: ['stateTracker', 'gameSystems'],
            expectedGlobalRevision: legacyGlobal.revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision });
        expect(legacyLoad.status).toBe(200);
        const afterLegacy = repo.getComponent('global', 'current', 'global-config').value;
        const convertedId = afterLegacy.syspromptSnippetDatabase[0].id;
        expect(convertedId).toMatch(/^[0-9a-f-]{36}$/);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.syspromptSectionOrder).toEqual([`lib:${convertedId}`]);
        expect(afterLegacy.gameCartridges.find(row => row.id === stored.cartridgeId)).toEqual(legacyCartridge);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    } finally {
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
    }
});

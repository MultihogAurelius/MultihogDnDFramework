import fs from 'node:fs';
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

test('custom-field HTTP approval rejects snapshots and stale reviews, with one atomic receipt', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-field-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        const repo = initializeMultihogRoot(root, { directories, chats });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Field', mutationId: 'create' });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (body, route = 'custom-fields/approve') => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${route}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        const input = { chatId: chat.chatId, expectedChatRevision: chat.revision, expectedGlobalRevision: 0,
            expectedCampaignRevision: 0, mutationId: 'approve', field: { tag: 'COURAGE', label: 'Courage', icon: '🦁',
                prompt: 'Track bravery.\nFORMAT:\nCourage: ((BAR)) value/100\nEXAMPLE:\nCourage: ((BAR)) 20/100',
                template: 'Courage: ((BAR)) 20/100' } };
        expect((await post({ ...input, customFields: [] })).status).toBe(400);
        expect((await post({ ...input, expectedCampaignRevision: undefined })).status).toBe(428);
        const result = await post(input);
        expect(result.status).toBe(200);
        expect(result.body.fieldId).toMatch(/^[0-9a-f-]{36}$/);
        expect(await post(input)).toEqual(result);
        const global = repo.getComponent('global', 'current', 'global-config');
        const campaign = repo.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(campaign.value.setup.customFieldStates.COURAGE).toBe(true);
        expect((await post({ ...input, mutationId: 'stale' })).status).toBe(409);
        const duplicate = await post({ ...input, mutationId: 'duplicate', expectedGlobalRevision: global.revision,
            expectedCampaignRevision: campaign.revision });
        expect(duplicate.status).toBe(422);
        expect(duplicate.body.code).toBe('INVALID_CUSTOM_FIELD_OUTPUT');
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(global);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(campaign);
        const manual = { ...input, expectedGlobalRevision: global.revision, expectedCampaignRevision: campaign.revision,
            mutationId: 'manual-create', operations: [{ type: 'create', field: { ...input.field, tag: 'LUCK', label: 'Luck', prompt: '' }, scope: 'chat', enabled: true }] };
        delete manual.field;
        const moduleResult = await post(manual, 'custom-modules/commit');
        expect(moduleResult.status).toBe(200);
        expect(moduleResult.body.created[0]).toMatchObject({ tag: 'LUCK' });
        expect(await post(manual, 'custom-modules/commit')).toEqual(moduleResult);
        expect((await post({ ...manual, mutationId: 'stale-manual' }, 'custom-modules/commit')).status).toBe(409);
        const clear = { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: moduleResult.body.revisions['global-config'], expectedCampaignRevision: moduleResult.body.revisions['campaign-config'],
            expectedTrackerRevision: 0, mutationId: 'clear-modules', moduleIds: [result.body.fieldId, moduleResult.body.created[0].id] };
        expect((await post({ ...clear, expectedTrackerRevision: undefined }, 'custom-modules/clear')).status).toBe(428);
        expect((await post({ ...clear, currentMemo: '' }, 'custom-modules/clear')).status).toBe(400);
        const cleared = await post(clear, 'custom-modules/clear');
        expect(cleared.status).toBe(200);
        expect([...cleared.body.affectedModuleIds].sort()).toEqual([...clear.moduleIds].sort());
        expect(await post(clear, 'custom-modules/clear')).toEqual(cleared);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase).toEqual([]);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    } finally {
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
    }
});

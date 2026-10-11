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

test('Cartridge library operations capture committed source and allocate identities atomically', async () => {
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
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/cartridges/commit`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        const base = (operation, mutationId) => ({ operation, mutationId, chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision });
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'custom-source', operations: [{ type: 'set', path: 'systemPromptTemplate', value: 'Committed extractor' }] });
        const create = base({ type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } }, 'create-library');
        const first = await post(create); expect(first.status).toBe(200); expect(await post(create)).toEqual(first);
        const id = first.body.cartridgeId; expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(first.body.cartridge.payload.systemPromptTemplate).toBe('Committed extractor');
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(1);
        expect(() => repo.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 1,
            mutationId: 'old-array-writer', operations: [{ type: 'set', path: 'gameCartridges', value: [] }] }))
            .toThrow(expect.objectContaining({ code: 'CARTRIDGE_INTENT_REQUIRED' }));
        expect((await post({ ...create, mutationId: 'forged', payload: {} })).status).toBe(400);
        expect((await post({ ...create, mutationId: 'stale' })).status).toBe(409);
        const importedFieldId = 'f337d682-5be3-4e5c-a7bb-6dd1c98891f3';
        const imported = await post(base({ type: 'import', cartridge: { format: 'multihog-game-cartridge', version: 1,
            name: 'Rules', description: '', icon: 'G', payload: { customFields: [{ id: importedFieldId, scope: 'chat', enabled: true,
                tag: 'COURAGE', label: 'Courage', icon: 'C', prompt: 'Track courage', template: '' }] } } }, 'import-library'));
        expect(imported.status).toBe(200); expect(imported.body.cartridge.name).toBe('Rules (2)');
        expect(imported.body.cartridge.payload.customFields[0].id).not.toBe(importedFieldId);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase).toBeUndefined();
        const metadata = base({ type: 'metadata', cartridgeId: id, metadata: { name: 'Renamed', description: 'New', icon: 'R' } }, 'rename-library');
        const before = repo.getComponent('global', 'current', 'global-config');
        repo.testHooks.beforeCommit = () => { throw new Error('Injected rollback'); };
        expect((await post(metadata)).status).toBe(500); expect(repo.getComponent('global', 'current', 'global-config')).toEqual(before);
        delete repo.testHooks.beforeCommit;
        const renamed = await post(metadata); expect(renamed.status).toBe(200); expect(renamed.body.cartridge.id).toBe(id);
        expect(renamed.body.cartridge.payload).toEqual(first.body.cartridge.payload);
        const updated = await post(base({ type: 'update', cartridgeId: id }, 'update-library'));
        expect(updated.status).toBe(200); expect(updated.body.cartridge.id).toBe(id);
        expect((await post(base({ type: 'delete', cartridgeId: '__stock__' }, 'delete-stock'))).status).toBe(400);
        const deleted = await post(base({ type: 'delete', cartridgeId: id }, 'delete-library'));
        expect(deleted.status).toBe(200);
        expect(repo.getComponent('global', 'current', 'global-config').value.gameCartridges).toHaveLength(1);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    } finally {
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
    }
});

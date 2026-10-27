import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { test, expect } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';
setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../src/multihog/registry.js');
const { closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/multihog.js');
test('tracker module HTTP contract requires captured revisions and returns exact idempotent acknowledgement', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-module-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true })); let server;
    try {
        initializeAppStateRoot(root); const chats = initializeChatStateRoot(directories); initializeMultihogRoot(root, { directories, chats });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Modules', mutationId: 'chat' });
        const app = express(); app.use(express.json()); app.use((request, _response, next) => { request.user = { directories }; next(); }); app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (endpoint, body) => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/tracker/modules/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
        };
        const inspected = await post('inspect', { chatId: chat.chatId }); expect(inspected).toMatchObject({ status: 200, cache: 'no-store' });
        expect(inspected.body.settings).not.toHaveProperty('stockPrompts'); const view = inspected.body;
        const input = { chatId: chat.chatId, expectedChatRevision: view.chatRevision, expectedGlobalRevision: view.revisions['global-config'], expectedCampaignRevision: view.revisions['campaign-config'],
            expectedSchedulerRevision: view.revisions.scheduler, mutationId: 'module-http', operation: { type: 'enabled', tag: 'PARTY', enabled: false } };
        expect(await post('commit', { operation: input.operation })).toMatchObject({ status: 428 });
        const saved = await post('commit', input); expect(saved).toMatchObject({ status: 200, body: { ok: true, operation: input.operation, settings: { modules: { party: false, 'benched party': false } } } });
        expect(await post('commit', input)).toEqual(saved);
        expect(await post('commit', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await post('commit', { ...input, operation: { type: 'replace', blockOrder: [] }, mutationId: 'snapshot' })).toMatchObject({ status: 400 });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve)); closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

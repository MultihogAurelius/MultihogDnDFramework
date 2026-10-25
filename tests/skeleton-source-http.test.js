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
const { initializeLorebookRoot, closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/multihog.js');

test('Skeleton source HTTP contracts expose scoped metadata and require revisioned immutable-book intents', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skeleton-source-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true })); let server;
    try {
        initializeAppStateRoot(root); const chats = initializeChatStateRoot(directories);
        initializeMultihogRoot(root, { directories, chats }); const lore = initializeLorebookRoot(root, directories.worlds);
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Sources', mutationId: 'chat' });
        lore.replaceBook('Source', { entries: { 0: { comment: 'Canon', content: 'PRIVATE SOURCE BODY' } } }, { scopeId: chat.chatId });
        const app = express(); app.use(express.json()); app.use((request, _response, next) => { request.user = { directories }; next(); }); app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (endpoint, body) => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
        };
        const inspected = await post('skeleton/sources/inspect', { chatId: chat.chatId });
        expect(inspected).toMatchObject({ status: 200, cache: 'no-store' }); expect(JSON.stringify(inspected.body)).not.toContain('PRIVATE SOURCE BODY');
        const view = inspected.body, input = { chatId: chat.chatId, scopeId: view.scopeId, mapRevision: view.mapRevision, configRevision: view.configRevision,
            inspectionToken: view.token, mutationId: 'http-source', operations: [{ type: 'select', bookIds: [view.books[0].id] }] };
        expect(await post('skeleton/sources/commit', { chatId: chat.chatId })).toMatchObject({ status: 428 });
        const saved = await post('skeleton/sources/commit', input); expect(saved).toMatchObject({ status: 200, body: { ok: true } }); expect(saved.body.inspection.books).toBeUndefined();
        expect(await post('skeleton/sources/commit', input)).toEqual(saved);
        expect(await post('skeleton/sources/commit', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await post('campaign/commit', { chatId: chat.chatId, component: 'map', expectedRevision: saved.body.inspection.mapRevision, mutationId: 'cached-client',
            operations: [{ type: 'set', path: 'worldProgressionSkeletonLorebookFilter', value: ['Source'] }] })).toMatchObject({ status: 410, body: { code: 'SKELETON_SOURCE_INTENT_REQUIRED' } });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root); fs.rmSync(root, { recursive: true, force: true });
    }
});

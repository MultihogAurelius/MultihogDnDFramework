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

test('Evolution site HTTP metadata is scoped; writes require inspected revisions and acknowledge idempotently', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-site-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        initializeMultihogRoot(root, { directories, chats });
        const lore = initializeLorebookRoot(root, directories.worlds);
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Sites', mutationId: 'chat',
            messages: [{ is_user: false, mes: '(Location: Ward)' }] });
        lore.replaceBook('Mutable title', { entries: { 0: { comment: 'Ward', extensions: { rpgCategory: 'LOC' },
            content: '[MAP]\n' + JSON.stringify({ version: 3, site: 'Ward', kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', connections: [], geometry: ['Private geometry'] }], assets: [] }) + '\n[/MAP]' } } }, { scopeId: chat.chatId });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (endpoint, body) => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/evolution/sites/${endpoint}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
        };
        const inspected = await post('inspect', { chatId: chat.chatId });
        expect(inspected).toMatchObject({ status: 200, cache: 'no-store' });
        expect(inspected.body.sites).toHaveLength(1); expect(JSON.stringify(inspected.body)).not.toContain('Private geometry');
        const input = { chatId: chat.chatId, scopeId: inspected.body.scopeId, expectedRevisions: inspected.body.revisions,
            inspectionToken: inspected.body.token, mutationId: 'http-site',
            operations: [{ type: 'select', ids: [inspected.body.sites[0].id] }] };
        expect(await post('commit', { chatId: chat.chatId })).toMatchObject({ status: 428, body: { code: 'REVISION_CONTRACT_REQUIRED' } });
        const saved = await post('commit', input);
        expect(saved).toMatchObject({ status: 200, body: { ok: true, inspection: { selectedIds: input.operations[0].ids } } });
        expect(await post('commit', input)).toEqual(saved);
        expect(await post('commit', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await post('inspect', { chatId: 'missing' })).toMatchObject({ status: 404 });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

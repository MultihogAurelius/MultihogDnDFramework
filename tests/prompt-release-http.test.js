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
test('prompt release HTTP metadata and captured reset acknowledge atomically and idempotently', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-release-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    let server;
    try {
        initializeAppStateRoot(root); const chats = initializeChatStateRoot(directories);
        initializeMultihogRoot(root, { directories, chats });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Release', mutationId: 'create', messages: [] });
        const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.user = { directories }; next(); }); app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
        async function post(endpoint, body) {
            const target = endpoint === 'reset' ? 'prompts/reset' : `prompts/release/${endpoint}`;
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${target}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
        }
        const view = await post('inspect', { chatId: chat.chatId }); expect(view).toMatchObject({ status: 200, cache: 'no-store' });
        expect(JSON.stringify(view.body)).not.toContain('systemPromptTemplate');
        const input = { chatId: chat.chatId, expectedChatRevision: view.body.chatRevision, expectedRevisions: view.body.expectedRevisions,
            fingerprint: view.body.release.fingerprint, mutationId: 'release-http', categories: ['world'] };
        expect(await post('commit', { categories: [] })).toMatchObject({ status: 428 });
        const result = await post('commit', input); expect(result).toMatchObject({ status: 200, body: { ok: true, categories: ['world'] } });
        expect(await post('commit', input)).toEqual(result);
        expect(await post('commit', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await post('inspect', { chatId: 'missing' })).toMatchObject({ status: 404 });
        const current = (await post('inspect', { chatId: chat.chatId })).body;
        const reset = { chatId: chat.chatId, expectedChatRevision: current.chatRevision, expectedRevisions: current.expectedRevisions,
            fingerprint: current.release.fingerprint, mutationId: 'manual-reset-http', preset: 'core' };
        expect(await post('reset', reset)).toMatchObject({ status: 200, body: { ok: true, preset: 'core' } });
        expect((await post('inspect', { chatId: chat.chatId })).body.acknowledgedFingerprint).toBe(current.acknowledgedFingerprint);
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

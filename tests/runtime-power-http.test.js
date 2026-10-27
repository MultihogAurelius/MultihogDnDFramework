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

test('runtime power HTTP enforces captured contracts and rejects old snapshot power writers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-power-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    let server;
    try {
        let announce;
        const started = new Promise(resolve => { announce = resolve; });
        initializeAppStateRoot(root); const chats = initializeChatStateRoot(directories);
        const state = initializeMultihogRoot(root, { directories, chats, readSecret: () => 'fixture-only', provider: {
            async *dispatch(request) {
                announce(request);
                await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
                request.signal.throwIfAborted();
            },
        } });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Power', mutationId: 'create',
            messages: [{ is_user: true, mes: 'A question.' }, { is_user: false, mes: 'A reply.' }] });
        const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.user = { directories }; next(); }); app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
        async function post(route, body) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${route}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
        }
        for (const path of ['enabled', '.enabled', 'enabled.child']) expect(await post('global/commit', {
            expectedRevision: 0, mutationId: 'legacy-' + path, operations: [{ type: 'set', path, value: false }] }))
            .toMatchObject({ status: 410, body: { code: 'RUNTIME_POWER_INTENT_REQUIRED' } });
        const input = { chatId: chat.chatId, enabled: false, expectedRevision: 0, mutationId: 'power-http' };
        expect(await post('runtime/power', { chatId: chat.chatId, enabled: false })).toMatchObject({ status: 428 });
        expect(await post('runtime/power', { ...input, enabled: 'false' })).toMatchObject({ status: 400 });
        const result = await post('runtime/power', input);
        expect(result).toMatchObject({ status: 200, cache: 'no-store', body: { chatId: chat.chatId, enabled: false, revision: 1, cancelledRunIds: [] } });
        expect(await post('runtime/power', input)).toEqual(result);
        expect(await post('runtime/power', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409 });
        expect(await post('runtime/power', { ...input, enabled: true })).toMatchObject({ status: 409 });
        expect(await post('runtime/power', { ...input, enabled: true, expectedRevision: 1, mutationId: 'power-on' })).toMatchObject({ status: 200 });
        const profile = state.saveGenerationProfile({ name: 'Fixture', provider: 'openai', config: { model: 'test-model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        const queued = chats.queueLorebookTask({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'manual-power', options: { mode: 'scene' } });
        const request = await started;
        expect(await post('runtime/power', { ...input, mutationId: 'stale-active' })).toMatchObject({ status: 409 });
        expect(request.signal.aborted).toBe(false);
        const stopped = await post('runtime/power', { ...input, expectedRevision: 2, mutationId: 'power-stop' });
        expect(stopped).toMatchObject({ status: 200, body: { cancelledRunIds: [queued.runId] } });
        expect(request.signal.aborted).toBe(true);
        expect(state.getGenerationRun(queued.runId).status).toBe('aborted');
        const competing = await Promise.all([true, false].map((enabled, index) => post('runtime/power', {
            chatId: chat.chatId, enabled, expectedRevision: 3, mutationId: `concurrent-power-${index}` })));
        expect(competing.map(result => result.status).sort()).toEqual([200, 409]);
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

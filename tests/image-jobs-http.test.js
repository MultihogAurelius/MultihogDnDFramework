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

test('real image HTTP routes survive subscriber loss, rename, cancellation and a late upstream response', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    let server, release, announce, captured;
    let started = new Promise(resolve => { announce = resolve; });
    try {
        initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        const repo = initializeMultihogRoot(root, { directories, chats, readSecret: () => 'fixture-only-secret',
            imageFetch: async (url, options) => {
                captured = { url: String(url), headers: options.headers }; announce();
                // Intentionally ignore abort, to prove a late response cannot apply a cancelled job.
                await new Promise(resolve => { release = resolve; });
                return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
            } });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Original', mutationId: 'create' });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const base = `http://127.0.0.1:${server.address().port}/api/multihog`;
        async function post(route, body) {
            const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        }
        expect((await post('/images/pollinations', { prompt: 'old request' })).status).toBe(410);
        expect((await post('/images/reference/reassign', {})).status).toBe(428);
        const importedRequest = { dataUrl: 'data:image/png;base64,BAUG', mutationId: 'manual-image-import' };
        expect((await post('/media/store', { dataUrl: importedRequest.dataUrl })).status).toBe(428);
        const imported = await post('/media/store', importedRequest);
        expect(imported.status).toBe(200);
        expect((await post('/media/store', importedRequest)).body).toEqual(imported.body);
        expect(imported.body.reference).toMatch(/^\/api\/multihog\/images\/media\/[a-f0-9]{64}$/);
        const importedMedia = await fetch(`http://127.0.0.1:${server.address().port}${imported.body.reference}`);
        expect([...new Uint8Array(await importedMedia.arrayBuffer())]).toEqual([4, 5, 6]);
        expect(fs.readdirSync(root)).not.toContain('files');
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Captain' } }] });
        const imageSubject = chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'player' }, mutationId: 'image-subject' }).subject;
        const request = { chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: imageSubject.id, subjectChecksum: imageSubject.checksum }, prompt: 'Private prompt', mutationId: 'image' };
        expect((await post('/images/start', { ...request, target: { field: 'customPortraits', key: 'Sera' }, mutationId: 'retired-target' })).status).toBe(410);
        expect((await post('/images/start', { ...request, mutationId: null })).status).toBe(428);
        const queued = await post('/images/start', request);
        expect(queued.status).toBe(202);
        expect((await post('/images/start', request)).body).toEqual(queued.body);
        await started;
        expect(captured.url).not.toContain('fixture-only-secret');
        expect(captured.headers.Authorization).toBe('Bearer fixture-only-secret');
        // No subscriber remains connected while the worker runs.
        chats.renameChat({ chatId: chat.chatId, name: 'Renamed', expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'rename' });
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        release();
        for (let n = 0; n < 100 && repo.images.get(queued.body.jobId).status !== 'succeeded'; n++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        const loaded = await fetch(`${base}/images/jobs/${queued.body.jobId}`);
        const result = await loaded.json();
        expect(result).toMatchObject({ chatId: chat.chatId, status: 'succeeded', output: { applied: true } });
        expect(JSON.stringify(result)).not.toContain('fixture-only-secret');
        expect(JSON.stringify(result)).not.toContain('Private prompt');
        const media = await fetch(`http://127.0.0.1:${server.address().port}${result.output.reference}`);
        expect(media.status).toBe(200);
        expect(media.headers.get('x-content-type-options')).toBe('nosniff');
        expect([...new Uint8Array(await media.arrayBuffer())]).toEqual([1, 2, 3]);
        expect(repo.getComponent('campaign', other.chatId, 'visual').revision).toBe(0);
        const listed = await post('/images/list', { chatId: chat.chatId });
        expect(listed.body.jobs).toHaveLength(1);
        expect((await fetch(`${base}/images/status`)).status).toBe(200);
        started = new Promise(resolve => { announce = resolve; });
        const cancelled = await post('/images/start', { ...request, target: null,
            expectedChatRevision: chats.getChat(chat.chatId).revision, mutationId: 'cancel-image' });
        await started;
        const job = repo.images.get(cancelled.body.jobId);
        const aborted = await post(`/images/jobs/${job.id}/abort`, { expectedRevision: job.revision, mutationId: 'abort' });
        expect(aborted.body.aborted).toBe(true);
        release(); await new Promise(resolve => setTimeout(resolve, 10));
        expect(repo.images.get(job.id).status).toBe('cancelled');
        repo.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'manual-player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Cormac', bio: 'Mage' } }] });
        const subject = chats.resolveVisualSubject({ chatId: other.chatId, expectedRevision: other.revision, loadToken: other.loadToken,
            selector: { kind: 'player' }, mutationId: 'manual-subject' }).subject;
        const approval = { chatId: other.chatId, expectedChatRevision: other.revision, expectedVisualRevision: 0,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, reference: imported.body.reference, mutationId: 'manual-approval' };
        const acknowledged = await post('/images/reference/commit', approval);
        expect(acknowledged.status).toBe(200);
        expect(acknowledged.body.value.customPortraits.cormac).toBe(imported.body.reference);
        expect((await post('/images/reference/commit', approval)).body).toEqual(acknowledged.body);
        expect((await post('/images/reference/commit', { ...approval, mutationId: 'stale-approval' })).status).toBe(409);
        const clearRequest = { chatId: other.chatId, expectedChatRevision: other.revision, expectedVisualRevision: acknowledged.body.revision,
            fields: ['customPortraits'], mutationId: 'clear-http' };
        expect((await post('/images/references/clear', { ...clearRequest, mutationId: null })).status).toBe(428);
        expect((await post('/images/references/clear', { ...clearRequest, fields: ['currentMemo'] })).status).toBe(400);
        const cleared = await post('/images/references/clear', clearRequest);
        expect(cleared.status).toBe(200);
        expect(cleared.body).toMatchObject({ clearedReferences: 1, value: { customPortraits: {} } });
        expect((await post('/images/references/clear', clearRequest)).body).toEqual(cleared.body);
        expect((await post('/images/references/clear', { ...clearRequest, mutationId: 'stale-clear-http' })).status).toBe(409);
        expect((await fetch(`${base}${imported.body.reference.replace('/api/multihog', '')}`)).status).toBe(200);
        expect((await post(`/images/jobs/${job.id}/retry`, { expectedRevision: job.revision, mutationId: 'stale' })).status).toBe(409);
        const libraryRequest = { expectedRevision: repo.getComponent('global', 'current', 'global-config').revision,
            mutationId: 'library-http', operations: [{ op: 'create', name: 'Sera', content: '[CORE]Captain[/CORE]', keys: ['Sera'],
                portraitSrc: imported.body.reference }] };
        expect((await post('/npc-library/commit', { ...libraryRequest, mutationId: null })).status).toBe(428);
        const library = await post('/npc-library/commit', libraryRequest);
        expect(library.status).toBe(200);
        expect(library.body.records[0]).toMatchObject({ name: 'Sera', portraitPath: imported.body.reference });
        expect((await post('/npc-library/commit', libraryRequest)).body).toEqual(library.body);
        expect((await post('/npc-library/commit', { ...libraryRequest, mutationId: 'stale-library' })).status).toBe(409);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    } finally {
        release?.(); closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
    }
});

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
const { router: worldInfo } = await import('../src/endpoints/worldinfo.js');

test('HTTP manifest revisions bind edits/deletion without accepting replacement scope snapshots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-entry-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        initializeAppStateRoot(root); const chats = initializeChatStateRoot(directories);
        initializeMultihogRoot(root, { directories, chats }); const lore = initializeLorebookRoot(root, directories.worlds);
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Entry UI', mutationId: 'create' });
        const book = lore.replaceBook('Mutable book', { entries: { 0: { uid: 0, comment: 'Sera', content: 'Original captain.',
            extensions: { rpgCategory: 'NPC', custom: 'keep' } } } }, { scopeId: chat.chatId });
        const id = book.data.entries[0].extensions.multihogStableId;
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: 0, mutationId: 'scope', state: { activeRouterKeys: [id], routerLog: [{ reason: 'Keep' }] } });
        const app = express(); app.use(express.json()); app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router); app.use('/api/worldinfo', worldInfo);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (endpoint, body) => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${endpoint}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
        };
        const inspect = () => post('worldinfo/entries/read', { ids: [id], scopeId: chat.chatId, includeEditTargets: true });
        const ordinary = { entries: { 0: { uid: 0, comment: 'Global record', content: 'Available to all.' } } };
        const ordinaryBook = await post('worldinfo/edit', { name: 'Looks_Scoped_NPCs', data: ordinary, expectedRevision: 0 });
        expect(ordinaryBook).toMatchObject({ status: 200, body: { bookId: lore.getBookId('Looks_Scoped_NPCs'), revision: 1 } });
        expect(await post('worldinfo/list', {})).toMatchObject({ status: 200, cache: 'no-store', body: [
            { file_id: 'Looks_Scoped_NPCs', scoped: false }, { file_id: 'Mutable book', scoped: true },
        ] });
        expect(await post('worldinfo/get', { name: 'Mutable book' })).toMatchObject({ status: 200, body: book.data });
        expect(await post('worldinfo/get', { name: 'MUTABLE BOOK', unscopedOnly: true })).toMatchObject({ status: 404, cache: 'no-store' });
        expect(await post('worldinfo/get', { name: 'Looks_Scoped_NPCs', unscopedOnly: true })).toMatchObject({ status: 200 });
        lore.replaceBook('Looks_Scoped_NPCs', ordinary, { scopeId: chat.chatId });
        expect(await post('worldinfo/get', { name: 'Looks_Scoped_NPCs', unscopedOnly: true })).toMatchObject({ status: 404 });
        const first = await inspect(), target = first.body.targets[0];
        expect(first.status).toBe(200); expect(first.cache).toBe('no-store');
        expect(target).toMatchObject({ id, revision: first.body.entries[0].revision, bookRevision: 1 });
        expect((await post('worldinfo/entries/read', { ids: [id] })).body.targets).toBeUndefined();
        expect(await post('worldinfo/entries/read', { ids: [id], scopeId: 'foreign', includeEditTargets: true })).toMatchObject({ status: 404 });
        expect(await post('worldinfo/entries/read', { ids: [id], includeEditTargets: true })).toMatchObject({ status: 400 });
        const input = { chatId: chat.chatId, scopeId: chat.chatId, entryId: id, bookId: target.bookId,
            expectedEntryRevision: target.revision, expectedBookRevision: target.bookRevision, expectedScopeRevision: 1,
            action: 'edit', fields: { content: 'Updated captain.' }, mutationId: 'http-entry-edit' };
        const result = await post('multihog/lore/entries/commit', input);
        expect(result).toMatchObject({ status: 200, body: { entryId: id, bookRevision: 2, scopeRevision: 1 } });
        expect(await post('multihog/lore/entries/commit', input)).toMatchObject({ status: 200, body: { entryId: id, bookRevision: 2 } });
        expect(await post('multihog/lore/entries/commit', { ...input, mutationId: 'stale' })).toMatchObject({ status: 409 });
        expect(await post('multihog/lore/entries/commit', { ...input, scopeState: {}, mutationId: 'snapshot' })).toMatchObject({ status: 400 });
        const rename = { bookId: target.bookId, name: 'Renamed book', expectedRevision: 2, mutationId: 'http-rename' };
        expect(await post('worldinfo/rename', rename)).toMatchObject({ status: 200,
            body: { bookId: target.bookId, name: rename.name, revision: 3 } });
        expect(await post('worldinfo/rename', rename)).toMatchObject({ status: 200, body: { revision: 3 } });
        expect(await post('worldinfo/rename', { ...rename, mutationId: 'stale-rename' })).toMatchObject({ status: 409 });
        expect((await inspect()).body.entries[0]).toMatchObject({ id, book: rename.name });
        const current = (await inspect()).body.targets[0];
        const deletion = { ...input, action: 'delete', expectedEntryRevision: current.revision, expectedBookRevision: current.bookRevision, mutationId: 'http-entry-delete' };
        delete deletion.fields;
        expect(await post('multihog/lore/entries/commit', deletion)).toMatchObject({ status: 200, body: { action: 'delete', scopeRevision: 2 } });
        expect(lore.getScopeState(chat.chatId).value).toMatchObject({ activeRouterKeys: [], routerLog: [{ reason: 'Keep' }] });
        expect(lore.readEntries([id])).toEqual([]);
    } finally {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

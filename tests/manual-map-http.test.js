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

test('manual map HTTP inspection freezes ownership/revisions; replacement acknowledges once and stale edits fail closed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-map-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        initializeMultihogRoot(root, { directories, chats });
        const lore = initializeLorebookRoot(root, directories.worlds);
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Map editor', mutationId: 'create-map-chat',
            messages: [{ is_user: false, mes: 'Sera waits. (Location: Ward)' }] });
        const document = { version: 3, site: 'Ward', kind: 'SETTLEMENT', areas: [{ id: 'square', name: 'Square',
            knowledge: 'KNOWN', connections: [], geometry: ['Old square.'] }], assets: [] };
        lore.replaceBook('Mutable label', { entries: { 0: { uid: 0, comment: 'Ward', extensions: { rpgCategory: 'LOC' },
            content: '[CORE]\nPreserve me.\n[/CORE]\n[MAP]\n' + JSON.stringify(document) + '\n[/MAP]' } } }, { scopeId: chat.chatId });
        const siteId = lore.catalog({ scopeId: chat.chatId })[0].id;
        lore.replaceBook('People', { entries: { 0: { uid: 0, comment: 'Sera', content: 'NPC-only body.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (endpoint, body) => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${endpoint}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
        };
        const inspected = await post('maps/inspect', { chatId: chat.chatId, siteId });
        const maps = await post('maps/list', { chatId: chat.chatId });
        expect(maps).toMatchObject({ status: 200, cache: 'no-store', body: { currentLocation: 'Ward' } });
        expect(maps.body.sites.map(row => row.entryId)).toEqual([siteId]); expect(JSON.stringify(maps.body)).not.toContain('NPC-only body');
        const npcs = await post('lore/present-npcs', { chatId: chat.chatId });
        expect(npcs).toMatchObject({ status: 200, cache: 'no-store' });
        expect(npcs.body.entries.map(row => row.label)).toEqual(['Sera']);
        expect(inspected.status).toBe(200); expect(inspected.cache).toBe('no-store');
        expect(inspected.body).toMatchObject({ chatId: chat.chatId, scopeId: chat.chatId, siteId, bookRevision: 1 });
        const edited = structuredClone(inspected.body.document); edited.areas[0].geometry = ['New square.'];
        const input = { chatId: chat.chatId, siteId, expectedBookRevision: inspected.body.bookRevision,
            expectedRevisions: inspected.body.expectedRevisions, mutationId: 'http-map-edit', command: { type: 'replace-map', document: edited } };
        const result = await post('evolution/sandbox/commit', input);
        expect(result).toMatchObject({ status: 200, body: { mapReplaced: true, entryId: siteId, mutationId: input.mutationId } });
        expect(result.body.document).toBeUndefined();
        expect(await post('evolution/sandbox/commit', input)).toEqual(result);
        const after = lore.readEntries([siteId]);
        expect(after[0].renderedCore).toContain('Preserve me.');
        expect(after[0].fields).toEqual([{ key: 'Overview', value: 'Preserve me.' }]);
        expect(lore.getMap(siteId).document.areas[0].geometry).toContain('New square.');
        expect(await post('evolution/sandbox/commit', { ...input, mutationId: 'stale-map' })).toMatchObject({ status: 409 });
        expect(await post('maps/inspect', { chatId: chat.chatId, siteId: 'LOC:999' })).toMatchObject({ status: 409 });
        expect(await post('evolution/sandbox/commit', { chatId: chat.chatId, siteId, command: input.command })).toMatchObject({ status: 428 });
        expect(lore.readEntries([siteId])).toEqual(after);
    } finally {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

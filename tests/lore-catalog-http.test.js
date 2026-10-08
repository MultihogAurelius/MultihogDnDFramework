import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeLorebookRoot, closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/worldinfo.js');

describe('read-only campaign lore catalog HTTP contract', () => {
    let root, repository, server, url;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-catalog-http-'));
        const worlds = path.join(root, 'worlds');
        repository = initializeLorebookRoot(root, worlds);
        const app = express();
        app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories: { root, worlds } }; next(); });
        app.use('/api/worldinfo', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        url = `http://127.0.0.1:${server.address().port}/api/worldinfo/catalog`;
    });
    afterEach(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        closeLorebookRepository(root);
        fs.rmSync(root, { recursive: true, force: true });
    });
    async function post(body) {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    }

    test('returns exact associated labels and activation state without bodies, logs or reconciliation writes', async () => {
        const book = repository.replaceBook('Human readable name', { entries: {
            0: { uid: 0, comment: 'Sera', key: ['Sera'], content: 'Private body', extensions: { rpgCategory: 'NPC' } },
        } }, { scopeId: 'scope-a' });
        repository.replaceBook('Foreign campaign', { entries: { 0: { uid: 0, comment: 'Foreign', key: [], content: 'Foreign body' } } },
            { scopeId: 'scope-b' });
        const id = book.data.entries[0].extensions.multihogStableId;
        repository.saveScopeState({ scopeId: 'scope-a', expectedRevision: 0, mutationId: 'pin',
            state: { pinnedRouterKeys: [id], routerLog: [{ secret: 'Not part of catalog response' }] } });
        const before = repository.getScopeState('scope-a');
        const result = await post({ scopeId: 'scope-a', includeScopeState: true });
        expect(result.status).toBe(200);
        expect(result.body.books).toEqual(['Human readable name']);
        expect(result.body.entries.map(row => row.id)).toEqual([id]);
        expect(result.body.scopeState).toEqual({ revision: before.revision,
            value: { activeRouterKeys: [], activeWorldKeys: [], pinnedRouterKeys: [id] } });
        expect(JSON.stringify(result.body)).not.toMatch(/Private body|Foreign body|Not part of catalog/);
        expect(repository.getScopeState('scope-a')).toEqual(before);
        expect((await post({ scopeId: 'scope-a' })).body.scopeState).toBeUndefined();
    });

    test('empty scope reads do not create state; missing scope fails closed', async () => {
        const before = repository.database.prepare('SELECT count(*) n FROM scope_state').get().n;
        const result = await post({ scopeId: 'empty-scope', includeScopeState: true });
        expect(result).toEqual({ status: 200, body: { books: [], entries: [], scopeState: {
            revision: 0, value: { activeRouterKeys: [], activeWorldKeys: [], pinnedRouterKeys: [] },
        } } });
        expect(repository.database.prepare('SELECT count(*) n FROM scope_state').get().n).toBe(before);
        expect(await post({ includeScopeState: true })).toMatchObject({ status: 400, body: { code: 'SCOPE_REQUIRED' } });
    });
});

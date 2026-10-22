import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeLorebookRoot, closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/worldinfo.js');

describe('explicit lore scope state HTTP reads', () => {
    let root, repository, server, url;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-scope-http-'));
        const worlds = path.join(root, 'worlds'); repository = initializeLorebookRoot(root, worlds);
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories: { root, worlds } }; next(); });
        app.use('/api/worldinfo', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        url = `http://127.0.0.1:${server.address().port}/api/worldinfo`;
    });
    afterEach(async () => {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        closeLorebookRepository(root); fs.rmSync(root, { recursive: true, force: true });
    });
    async function post(endpoint, body) {
        const response = await fetch(`${url}/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    }
    test('scope state is complete and correctly bound while history remains metadata-only', async () => {
        const committed = repository.saveScopeState({ scopeId: 'scope-a', expectedRevision: 0, mutationId: 'source', state: {
            activeRouterKeys: ['NPC:1'], activeWorldKeys: ['WORLD:2'], pinnedRouterKeys: ['NPC:1'],
            keywordActivatedKeys: ['WORLD:2'], routerLog: [{ reason: 'Preserved log' }], campaignBooks: ['People'],
        } });
        expect(await post('scope/get', { scopeId: 'scope-a' })).toEqual({ status: 200,
            body: { scopeId: 'scope-a', scopeState: committed.scopeState } });
        const history = await post('history/list', { scopeId: 'scope-a' });
        expect(history.status).toBe(200); expect(history.body.scopeState).toBeUndefined();
        expect(JSON.stringify(history.body)).not.toContain('Preserved log');
        expect(repository.getScopeState('scope-a')).toEqual(committed.scopeState);
    });
    test('missing scopes fail explicitly; an explicit empty scope reads without creating rows', async () => {
        expect(await post('scope/get', {})).toMatchObject({ status: 400, body: { code: 'SCOPE_REQUIRED' } });
        expect(await post('scope/get', { scopeId: 'empty' })).toEqual({ status: 200,
            body: { scopeId: 'empty', scopeState: { revision: 0, value: {} } } });
        expect(repository.database.prepare('SELECT count(*) n FROM scope_state').get().n).toBe(0);
    });
});

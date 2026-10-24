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
    function seed() {
        const book = repository.replaceBook('People', { entries: {
            0: { comment: 'Sera', content: 'Active body', key: ['Sera'], extensions: { rpgCategory: 'NPC' } },
            1: { comment: 'Inactive', content: 'Never download this inactive body', extensions: { rpgCategory: 'NPC' } },
        } }, { scopeId: 'scope-a' });
        const id = book.data.entries[0].extensions.multihogStableId;
        repository.saveScopeState({ scopeId: 'scope-a', mutationId: 'scope', expectedRevision: 0,
            state: { activeRouterKeys: [id], keywordActivatedKeys: [id], routerLog: [{ reason: 'Retain me' }] } });
        return id;
    }
    test('view reads only associated active/pinned bodies and does not write or include inactive content', async () => {
        const id = seed();
        const foreign = repository.replaceBook('Foreign', { entries: { 0: { comment: 'Foreign', content: 'Foreign body' } } }, { scopeId: 'scope-b' });
        const foreignId = foreign.data.entries[0].extensions.multihogStableId;
        repository.saveScopeState({ scopeId: 'scope-a', mutationId: 'dangling', expectedRevision: 1,
            state: { activeRouterKeys: [id, foreignId], pinnedRouterKeys: [id] } });
        const before = repository.getScopeState('scope-a');
        const result = await post('scope/view', { scopeId: 'scope-a' });
        expect(result.status).toBe(200); expect(result.body.entries.map(row => row.id)).toEqual([id]);
        expect(JSON.stringify(result.body)).not.toMatch(/Never download|Foreign body/);
        expect(result.body.scopeState).toEqual(before); expect(repository.getScopeState('scope-a')).toEqual(before);
    });
    test('pin/unpin/deactivate are revisioned leaf intents that retain logs and do not consume Agent undo slots', async () => {
        const id = seed(); const history = repository.listHistory('scope-a');
        const pin = { scopeId: 'scope-a', id, action: 'set-pin', pinned: true, expectedRevision: 1, mutationId: 'pin' };
        expect(await post('scope/commit', pin)).toMatchObject({ status: 200, body: { revision: 2, pinned: true, changed: true } });
        expect(await post('scope/commit', pin)).toMatchObject({ status: 200, body: { revision: 2, idempotent: true } });
        expect(repository.getScopeState('scope-a').value).toMatchObject({ activeRouterKeys: [id], pinnedRouterKeys: [id], keywordActivatedKeys: [], routerLog: [{ reason: 'Retain me' }] });
        expect(await post('scope/commit', { ...pin, mutationId: 'bad-deactivate', action: 'deactivate', expectedRevision: 2 }))
            .toMatchObject({ status: 409, body: { code: 'ENTRY_PINNED' } });
        expect(await post('scope/commit', { ...pin, mutationId: 'unpin', pinned: false, expectedRevision: 2 })).toMatchObject({ status: 200, body: { revision: 3 } });
        expect(await post('scope/commit', { scopeId: 'scope-a', id, action: 'deactivate', expectedRevision: 3, mutationId: 'deactivate' }))
            .toMatchObject({ status: 200, body: { revision: 4 } });
        expect(repository.getScopeState('scope-a').value.activeRouterKeys).toEqual([]);
        expect(repository.getScopeState('scope-a').value.routerLog).toEqual([{ reason: 'Retain me' }]);
        expect(repository.listHistory('scope-a')).toEqual(history);
    });
    test('stale, foreign and reused intents fail closed without changing scope', async () => {
        const id = seed(), base = { scopeId: 'scope-a', id, action: 'deactivate', expectedRevision: 1, mutationId: 'first' };
        expect(await post('scope/commit', base)).toMatchObject({ status: 200 });
        const before = repository.getScopeState('scope-a');
        expect(await post('scope/commit', { ...base, mutationId: 'stale' })).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await post('scope/commit', { ...base, action: 'set-pin', pinned: true })).toMatchObject({ status: 409, body: { code: 'MUTATION_ID_REUSE' } });
        expect(await post('scope/commit', { ...base, scopeId: 'foreign', expectedRevision: 0 })).toMatchObject({ status: 404 });
        expect(await post('scope/commit', { scopeId: 'scope-a', id, action: 'deactivate' })).toMatchObject({ status: 428 });
        expect(repository.getScopeState('scope-a')).toEqual(before);
    });
    test('clear-log changes only its leaf, retains its retry receipt and does not create Agent history', async () => {
        const id = seed(), before = repository.getScopeState('scope-a'), history = repository.listHistory('scope-a');
        const intent = { scopeId: 'scope-a', action: 'clear-log', expectedRevision: before.revision, mutationId: 'clear-log' };
        const cleared = await post('scope/commit', intent);
        expect(cleared).toMatchObject({ status: 200, body: { action: 'clear-log', changed: true, revision: 2 } });
        expect(cleared.body.id).toBeUndefined();
        expect(repository.getScopeState('scope-a').value).toEqual({ ...before.value, routerLog: [] });
        expect(repository.getScopeState('scope-a').value.activeRouterKeys).toEqual([id]);
        expect(await post('scope/commit', intent)).toMatchObject({ status: 200, body: { revision: 2, idempotent: true } });
        expect(await post('scope/commit', { ...intent, mutationId: 'stale-clear' })).toMatchObject({ status: 409 });
        expect(await post('scope/commit', { ...intent, expectedRevision: 2, mutationId: 'no-op' }))
            .toMatchObject({ status: 200, body: { changed: false, revision: 2 } });
        expect(await post('scope/commit', { ...intent, expectedRevision: 2, mutationId: 'with-id', id }))
            .toMatchObject({ status: 400, body: { code: 'INVALID_SCOPE_INTENT' } });
        expect(repository.listHistory('scope-a')).toEqual(history);
        const receipt = repository.database.prepare('SELECT response_json FROM mutation_receipts WHERE mutation_id = ?').get(intent.mutationId);
        expect(receipt.response_json).not.toContain('Retain me');
        expect(receipt.response_json.length).toBeLessThan(512);
    });
    test('a failed log clear rolls back state and receipt, then the same intent can retry', async () => {
        seed(); const before = repository.getScopeState('scope-a');
        const intent = { scopeId: 'scope-a', action: 'clear-log', expectedRevision: before.revision, mutationId: 'failed-log-clear' };
        repository.database.exec(`CREATE TEMP TRIGGER reject_log_clear BEFORE UPDATE ON scope_state
            BEGIN SELECT RAISE(ABORT, 'injected log clear failure'); END`);
        expect(await post('scope/commit', intent)).toMatchObject({ status: 500 });
        expect(repository.getScopeState('scope-a')).toEqual(before);
        expect(repository.database.prepare('SELECT count(*) n FROM mutation_receipts WHERE mutation_id = ?').get(intent.mutationId).n).toBe(0);
        repository.database.exec('DROP TRIGGER reject_log_clear');
        expect(await post('scope/commit', intent)).toMatchObject({ status: 200, body: { changed: true, revision: before.revision + 1 } });
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeLorebookRoot, closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/worldinfo.js');

describe('revisioned lore history HTTP intents', () => {
    let root, repository, server, url, id;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-history-http-'));
        const worlds = path.join(root, 'worlds'); repository = initializeLorebookRoot(root, worlds);
        const created = repository.replaceBook('People', { entries: { 0: { uid: 0, comment: 'Sera', key: ['Sera'],
            content: 'Original', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: 'scope-a' });
        id = created.data.entries[0].extensions.multihogStableId;
        repository.commitEntries({ scopeId: 'scope-a', mutationId: 'pass', operations: [{ op: 'replace', id, content: 'Changed' }] });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories: { root, worlds } }; next(); });
        app.use('/api/worldinfo', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        url = `http://127.0.0.1:${server.address().port}/api/worldinfo/history`;
    });
    afterEach(async () => {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        closeLorebookRepository(root); fs.rmSync(root, { recursive: true, force: true });
    });
    async function post(action, body) {
        const response = await fetch(`${url}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    }
    const intent = (revision, mutationId = 'undo-1') => ({ scopeId: 'scope-a', expectedRevision: revision, mutationId });

    test('requires an explicit scope and inspected revision for every public history mutation', async () => {
        expect(await post('list', {})).toMatchObject({ status: 400, body: { code: 'SCOPE_REQUIRED' } });
        const before = repository.inspectHistory('scope-a');
        for (const action of ['undo', 'redo', 'clear']) {
            expect(await post(action, { scopeId: 'scope-a' })).toMatchObject({ status: 428, body: { code: 'REVISION_REQUIRED' } });
        }
        expect(repository.inspectHistory('scope-a')).toEqual(before);
        expect(repository.database.prepare('SELECT count(*) n FROM mutation_receipts').get().n).toBe(1);
    });
    test('undo and redo acknowledge the exact scope, revision, IDs and retry identity', async () => {
        const inspected = await post('list', { scopeId: 'scope-a' });
        expect(inspected.status).toBe(200); expect(inspected.body.revision).toMatch(/^[a-f0-9]{64}$/);
        const body = intent(inspected.body.revision);
        const undone = await post('undo', body);
        expect(undone).toMatchObject({ status: 200, body: { changed: true, action: 'undo', scopeId: 'scope-a',
            mutationId: 'undo-1', affectedIds: [id], projection: 'current', idempotent: false } });
        expect(repository.readEntries([id])[0].entry.content).toBe('Original');
        const retry = await post('undo', body);
        expect(retry.body).toMatchObject({ revision: undone.body.revision, historyId: undone.body.historyId, idempotent: true });
        expect(repository.getScopeState('scope-a').revision).toBe(undone.body.scopeRevision);
        expect(await post('redo', intent(undone.body.revision, 'redo-1'))).toMatchObject({ status: 200, body: { changed: true } });
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');
        expect(repository.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
    test('a concurrent intent at the same inspected revision cannot undo a second pass', async () => {
        repository.commitEntries({ scopeId: 'scope-a', mutationId: 'pass-2', operations: [{ op: 'replace', id, content: 'Second' }] });
        const { revision } = repository.inspectHistory('scope-a');
        const results = await Promise.all([post('undo', intent(revision, 'one')), post('undo', intent(revision, 'two'))]);
        expect(results.map(result => result.status).sort()).toEqual([200, 409]);
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');
        expect(repository.listHistory('scope-a').filter(row => row.applied)).toHaveLength(1);
    });
    test('a reused mutation ID cannot change direction or revision', async () => {
        const { revision } = repository.inspectHistory('scope-a'); await post('undo', intent(revision));
        expect(await post('redo', intent(revision))).toMatchObject({ status: 409, body: { code: 'MUTATION_ID_REUSE' } });
    });
    test('scope writes and whole-book edits invalidate a previously inspected history', async () => {
        const { revision } = repository.inspectHistory('scope-a');
        repository.saveScopeState({ scopeId: 'scope-a', mutationId: 'activate', expectedRevision: 0, state: { activeRouterKeys: [id] } });
        expect(await post('undo', intent(revision))).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        const next = repository.inspectHistory('scope-a').revision;
        const book = repository.getBook('People'); book.entries[0].content = 'Hand edited';
        repository.replaceBook('People', book);
        expect(await post('undo', intent(next))).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
    });
    test('even a fresh inspection cannot overwrite a hand edit outside the outgoing picture', async () => {
        const book = repository.getBook('People'); book.entries[0].content = 'Hand edited'; repository.replaceBook('People', book);
        const { revision } = repository.inspectHistory('scope-a');
        expect(await post('undo', intent(revision))).toMatchObject({ status: 409, body: { code: 'HISTORY_PICTURE_CONFLICT' } });
        expect(repository.readEntries([id])[0].entry.content).toBe('Hand edited');
    });
    test('undo preserves independent later scope leaves and redo restores references cleaned by undo', async () => {
        repository.saveScopeState({ scopeId: 'scope-a', expectedRevision: 0, mutationId: 'scope-baseline',
            state: { activeRouterKeys: [id], keywordActivatedKeys: [] } });
        const created = repository.commitEntries({ scopeId: 'scope-a', mutationId: 'new-person', operations: [
            { op: 'create', book: 'People', category: 'NPC', label: 'Cooper', content: 'A dockmaster.' },
        ], scopeState: { activeRouterKeys: [id, '$created:0'], keywordActivatedKeys: [] } }).created[0].id;
        repository.saveScopeState({ scopeId: 'scope-a', expectedRevision: repository.getScopeState('scope-a').revision,
            mutationId: 'later-keyword-scan', state: { activeRouterKeys: [id, created], keywordActivatedKeys: [id, created], activeWorldKeys: [id] } });
        const undone = await post('undo', intent(repository.inspectHistory('scope-a').revision, 'leaf-undo'));
        expect(undone.status).toBe(200);
        expect(repository.getScopeState('scope-a').value).toEqual({ activeRouterKeys: [id], keywordActivatedKeys: [id], activeWorldKeys: [id] });
        expect(repository.readEntries([created])).toEqual([]);
        const redone = await post('redo', intent(undone.body.revision, 'leaf-redo'));
        expect(redone.status).toBe(200);
        expect(repository.getScopeState('scope-a').value).toEqual({ activeRouterKeys: [id, created], keywordActivatedKeys: [id, created], activeWorldKeys: [id] });
        expect(repository.readEntries([created])).toHaveLength(1);
    });
    test('clear is revisioned, idempotent and does not change lore bodies or scope', async () => {
        const before = repository.getScopeState('scope-a'); const { revision } = repository.inspectHistory('scope-a');
        const body = intent(revision, 'clear');
        expect(await post('clear', body)).toMatchObject({ status: 200, body: { cleared: 1, history: [] } });
        expect(await post('clear', body)).toMatchObject({ status: 200, body: { cleared: 1, idempotent: true } });
        expect(repository.getScopeState('scope-a')).toEqual(before);
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');
    });
    test('history inspections and mutation receipts do not copy the live scope log', async () => {
        repository.saveScopeState({ scopeId: 'scope-a', mutationId: 'large-log', expectedRevision: 0,
            state: { routerLog: [{ text: 'Private log material'.repeat(10000) }] } });
        const listed = await post('list', { scopeId: 'scope-a' });
        expect(JSON.stringify(listed.body)).not.toContain('Private log material');
        const cleared = await post('clear', intent(listed.body.revision, 'small-history-receipt'));
        expect(cleared.status).toBe(200); expect(JSON.stringify(cleared.body)).not.toContain('Private log material');
        expect(repository.database.prepare('SELECT length(response_json) n FROM mutation_receipts WHERE mutation_id = ?')
            .get('small-history-receipt').n).toBeLessThan(4096);
        expect(repository.getScopeState('scope-a').value.routerLog[0].text).toContain('Private log material');
    });
    test('pre-commit failure rolls back history, content and receipt; the same intent remains retryable', async () => {
        const before = repository.inspectHistory('scope-a'); const body = intent(before.revision);
        repository.testHooks.beforeDatabaseCommit = () => { throw new Error('Injected history failure'); };
        expect((await post('undo', body)).status).toBe(500);
        expect(repository.inspectHistory('scope-a')).toEqual(before);
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');
        delete repository.testHooks.beforeDatabaseCommit;
        expect(await post('undo', body)).toMatchObject({ status: 200, body: { changed: true } });
    });
    test('created-book undo refuses unrelated new entries and foreign associations', async () => {
        for (const modification of ['entry', 'scope']) {
            const bookName = `Created-${modification}`, scopeId = `created-${modification}`;
            repository.commitEntries({ scopeId, mutationId: `create-${modification}`, operations: [{ op: 'create', book: bookName,
                entry: { comment: 'Created', content: 'Keep', key: ['Created'] } }] });
            if (modification === 'entry') {
                const book = repository.getBook(bookName);
                book.entries[4] = { uid: 4, comment: 'Unrelated', content: 'Never silently delete' };
                repository.replaceBook(bookName, book);
            } else repository.attachBookToScope('foreign-scope', bookName);
            const { revision } = repository.inspectHistory(scopeId);
            expect(await post('undo', { scopeId, expectedRevision: revision, mutationId: `undo-${modification}` }))
                .toMatchObject({ status: 409, body: { code: 'HISTORY_PICTURE_CONFLICT' } });
            expect(repository.getBook(bookName)).not.toBeNull();
        }
    });
    test('idempotent retries reconcile failed projection replacement and deletion without applying history twice', async () => {
        for (const failure of ['publish', 'delete']) {
            const scopeId = failure === 'publish' ? 'scope-a' : 'projection-delete';
            if (failure === 'delete') repository.commitEntries({ scopeId, mutationId: 'create-delete-projection', operations: [
                { op: 'create', book: 'Projection Delete', entry: { comment: 'Temporary', content: 'Keep until undone' } },
            ] });
            const hook = failure === 'publish' ? 'beforeProjectionPublish' : 'beforeProjectionDelete';
            repository.testHooks[hook] = () => { throw new Error(`Injected ${failure} failure`); };
            const body = { scopeId, expectedRevision: repository.inspectHistory(scopeId).revision, mutationId: `retry-${failure}` };
            const result = await post('undo', body);
            expect(result).toMatchObject({ status: 200, body: { changed: true, projection: 'dirty' } });
            const state = repository.inspectHistory(scopeId);
            delete repository.testHooks[hook];
            expect(await post('undo', body)).toMatchObject({ status: 200, body: { idempotent: true,
                projection: { healthy: true, dirtyBooks: 0, tombstones: 0 } } });
            expect(repository.inspectHistory(scopeId)).toEqual(state);
        }
    });
});

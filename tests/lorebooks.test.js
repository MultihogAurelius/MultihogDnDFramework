import { changeLoreHistory } from './lore-history-intent.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createLorebookBackup, restoreLorebookBackup } from '../src/lorebooks/backup.js';
import { LorebookMutationReuseError, LorebookRevisionConflictError } from '../src/lorebooks/errors.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';

const bookWithEntry = (label, content) => ({
    entries: { 0: { uid: 0, key: [label], keysecondary: [], comment: label, content,
        extensions: { rpgCategory: 'NPC' } } },
});
const stableId = entry => entry.extensions.multihogStableId;

describe('SQLite lorebook repository', () => {
    let root;
    let repository;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-lorebooks-'));
        repository = new LorebookRepository(root, { importExisting: false });
    });

    afterEach(() => {
        repository?.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('round-trips book and entry fields while assigning an immutable compact ID', () => {
        const first = repository.replaceBook('Campaign_NPCs', {
            name: 'NPC display name',
            customBookField: { preserve: true },
            entries: {
                7: {
                    uid: 7,
                    key: ['Sera', 'Captain Venn'],
                    keysecondary: ['the captain'],
                    comment: 'Sera Venn',
                    content: 'Conceals a shipment.',
                    constant: false,
                    customEntryField: 42,
                    extensions: { rpgCategory: 'NPC', other: { preserve: true } },
                },
            },
        }, { scopeId: 'scope-a' });

        const id = first.data.entries[7].extensions.multihogStableId;
        expect(id).toMatch(/^NPC:\d+$/);
        expect(repository.catalog({ scopeId: 'scope-a' })).toEqual([expect.objectContaining({
            id,
            label: 'Sera Venn',
            keys: ['Sera', 'Captain Venn'],
        })]);
        expect(first.data).toMatchObject({
            name: 'NPC display name',
            customBookField: { preserve: true },
            entries: {
                7: {
                    customEntryField: 42,
                    extensions: { rpgCategory: 'NPC', other: { preserve: true }, multihogStableId: id },
                },
            },
        });

        const changed = structuredClone(first.data);
        changed.entries[7].comment = 'Commander Sera';
        changed.entries[7].extensions.rpgCategory = 'FAC';
        const second = repository.replaceBook('Campaign_NPCs', changed, { expectedRevision: 1 });
        expect(second.data.entries[7].extensions.multihogStableId).toBe(id);
    });

    test('uses revision checks for whole-book writes', () => {
        repository.replaceBook('One', { entries: {} });
        expect(() => repository.replaceBook('One', { entries: {} }, { expectedRevision: 0 }))
            .toThrow(LorebookRevisionConflictError);
        expect(repository.replaceBook('One', { entries: {} }, { expectedRevision: 1 }).revision).toBe(2);
    });

    test('catalog roles follow explicit entry metadata through rename, move and direct SQL edits', () => {
        const book = repository.replaceBook('Ordinary_Skeleton', { entries: {
            0: { comment: 'Canon', content: 'Body not returned in catalog.', extensions: { rpgCategory: 'WORLD' } },
            1: { comment: 'Hidden seed', content: 'Secret seed.', extensions: { rpgCategory: 'LOC', rpgSkeleton: true } },
            2: { comment: 'Report', content: 'History.', extensions: { rpgCategory: 'WORLD', rpgWorldProgression: {} } },
            3: { comment: 'Malformed role', content: 'Ordinary lore.', extensions: { rpgCategory: 'WORLD', rpgSkeleton: 'true', rpgWorldProgression: [] } },
        } }, { scopeId: 'roles' });
        const ids = Object.values(book.data.entries).map(stableId);
        const roles = () => repository.catalog({ scopeId: 'roles' }).map(row =>
            ({ id: row.id, isSkeleton: row.isSkeleton, isWorldReport: row.isWorldReport }));
        const expected = [
            { id: ids[0], isSkeleton: false, isWorldReport: false },
            { id: ids[1], isSkeleton: true, isWorldReport: false },
            { id: ids[2], isSkeleton: false, isWorldReport: true },
            { id: ids[3], isSkeleton: false, isWorldReport: false },
        ];
        expect(roles()).toEqual(expect.arrayContaining(expected));
        repository.database.prepare('UPDATE lorebooks SET name = ? WHERE name = ?').run('Renamed mixed canon', 'Ordinary_Skeleton');
        expect(roles()).toEqual(expect.arrayContaining(expected));
        repository.moveEntry({ id: ids[1], targetBook: 'Moved premises', scopeId: 'roles' });
        expect(roles()).toEqual(expect.arrayContaining(expected));
        repository.database.prepare(`UPDATE entries SET extra_json = json_set(extra_json, '$.extensions.rpgSkeleton', json('true'))
            WHERE public_id = ?`).run(ids[2]);
        expect(roles()).toContainEqual({ id: ids[2], isSkeleton: true, isWorldReport: false });
        for (const row of repository.catalog({ scopeId: 'roles' })) {
            expect(row).not.toHaveProperty('content');
            expect(row).not.toHaveProperty('extensions');
        }
    });

    test('moves without changing identity and copies with a new identity', () => {
        const source = repository.replaceBook('Source', {
            entries: { 0: { uid: 0, key: ['Gate'], keysecondary: [], comment: 'Gate', content: 'Stone.', extensions: { rpgCategory: 'LOC' } } },
        });
        repository.replaceBook('Target', { entries: {} });
        const id = source.data.entries[0].extensions.multihogStableId;
        const copied = repository.moveEntry({ id, targetBook: 'Target', copy: true });
        expect(copied.id).not.toBe(id);
        expect(copied.id).toMatch(/^LOC:\d+$/);
        const moved = repository.moveEntry({ id, targetBook: 'Target' });
        expect(moved.id).toBe(id);
        expect(repository.getBook('Source').entries).toEqual({});
        expect(Object.values(repository.getBook('Target').entries).map(entry => entry.extensions.multihogStableId))
            .toEqual(expect.arrayContaining([id, copied.id]));
    });

    test('normalizes custom prefixes and never reuses an allocated global number', () => {
        const first = repository.replaceBook('Custom', {
            entries: { 0: { uid: 0, comment: 'Cipher', content: '', extensions: { rpgCategory: 'secret society' } } },
        });
        const firstId = first.data.entries[0].extensions.multihogStableId;
        expect(firstId).toMatch(/^SECRETSOCIETY:\d+$/);
        const usedNumber = Number(firstId.split(':')[1]);

        repository.replaceBook('Custom', { entries: {} }, { expectedRevision: first.revision });
        const imported = repository.replaceBook('Imported', {
            entries: {
                0: {
                    uid: 0,
                    comment: 'Attempted reuse',
                    content: '',
                    extensions: { rpgCategory: 'NPC', multihogStableId: `NPC:${usedNumber}` },
                },
            },
        });
        const importedId = imported.data.entries[0].extensions.multihogStableId;
        expect(importedId).not.toBe(`NPC:${usedNumber}`);
        expect(Number(importedId.split(':')[1])).toBeGreaterThan(usedNumber);
    });

    test('returns every scoped entry exactly once when scope and explicit books overlap', () => {
        repository.replaceBook('NPCs', {
            entries: {
                0: { uid: 0, key: ['Sera'], comment: 'Sera', content: '', extensions: { rpgCategory: 'NPC' } },
                1: { uid: 1, key: ['Rook'], comment: 'Rook', content: '', extensions: { rpgCategory: 'NPC' } },
            },
        }, { scopeId: 'campaign-a' });
        const rows = repository.catalog({ scopeId: 'campaign-a', bookNames: ['NPCs'] });
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map(row => row.id)).size).toBe(2);
    });

    test('lists every associated scope book including empty books', () => {
        repository.replaceBook('NPCs', bookWithEntry('Sera', 'Known.'), { scopeId: 'campaign-a' });
        repository.replaceBook('Empty World', { entries: {} }, { scopeId: 'campaign-a' });
        repository.replaceBook('Other Campaign', { entries: {} }, { scopeId: 'campaign-b' });

        expect(repository.listScopeBooks('campaign-a')).toEqual(['Empty World', 'NPCs']);
        expect(repository.listScopeBooks('campaign-b')).toEqual(['Other Campaign']);
        expect(repository.listScopeBooks('')).toEqual([]);
    });

    test('keeps external-content FTS synchronized through SQL triggers', () => {
        const result = repository.replaceBook('NPCs', {
            entries: { 0: { uid: 0, key: ['Captain Venn'], keysecondary: [], comment: 'Sera', content: 'Conceals cargo.', extensions: { rpgCategory: 'NPC' } } },
        }, { scopeId: 'scope' });
        const id = result.data.entries[0].extensions.multihogStableId;
        expect(repository.searchEntries('Captain', { scopeId: 'scope' })[0].id).toBe(id);

        const row = repository.database.prepare('SELECT id FROM entries WHERE public_id = ?').get(id);
        repository.database.prepare('UPDATE entries SET content = ? WHERE id = ?').run('Knows the obsidian password.', row.id);
        expect(repository.searchEntries('obsidian', { scopeId: 'scope' })[0].id).toBe(id);
        repository.database.prepare('DELETE FROM entry_keywords WHERE entry_id = ?').run(row.id);
        expect(repository.searchEntries('Captain', { scopeId: 'scope' })).toEqual([]);

        const bookId = repository.database.prepare('SELECT id FROM lorebooks WHERE name = ?').get('NPCs').id;
        const now = Date.now();
        repository.database.prepare(`INSERT INTO entries(public_id, id_prefix, lorebook_id, uid, category, label,
            normalized_label, content, search_keywords, extra_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            'FAC:9000', 'FAC', bookId, 9, 'FAC', 'Night Ledger', 'night ledger', 'Tracks silver debts.', '', '{}', now, now,
        );
        const directId = repository.database.prepare('SELECT id FROM entries WHERE public_id = ?').get('FAC:9000').id;
        repository.database.prepare(`INSERT INTO entry_keywords(entry_id, kind, ordinal, value, normalized_value)
            VALUES (?, 0, 0, ?, ?)`).run(directId, 'Moon brokers', 'moon brokers');
        expect(repository.searchEntries('brokers', { scopeId: 'scope' })[0].id).toBe('FAC:9000');
        repository.database.prepare('DELETE FROM entries WHERE id = ?').run(directId);
        expect(repository.searchEntries('brokers', { scopeId: 'scope' })).toEqual([]);
    });

    test('detects and repairs deliberate FTS index drift', () => {
        const result = repository.replaceBook('NPCs', {
            entries: { 0: { uid: 0, key: ['Sera'], comment: 'Sera', content: 'Carries a moonstone.', extensions: { rpgCategory: 'NPC' } } },
        }, { scopeId: 'scope' });
        const id = result.data.entries[0].extensions.multihogStableId;
        const row = repository.database.prepare('SELECT * FROM entries WHERE public_id = ?').get(id);
        repository.database.prepare(`INSERT INTO entry_fts(entry_fts, rowid, public_id, label, content, search_keywords)
            VALUES ('delete', ?, ?, ?, ?, ?)`).run(row.id, row.public_id, row.label, row.content, row.search_keywords);
        expect(repository.database.prepare('SELECT rowid FROM entry_fts WHERE entry_fts MATCH ?').all('moonstone')).toEqual([]);
        expect(repository.verifySearchIndex()).toBe(false);
        expect(repository.repairSearchIndexIfNeeded()).toBe(true);
        expect(repository.verifySearchIndex()).toBe(true);
        expect(repository.database.prepare('SELECT rowid FROM entry_fts WHERE entry_fts MATCH ?').all('moonstone')).toHaveLength(1);
        expect(repository.searchEntries('moonstone', { scopeId: 'scope' })[0].id).toBe(id);
    });

    test('makes entry commits atomic and idempotent', () => {
        const book = repository.replaceBook('NPCs', {
            entries: { 0: { uid: 0, key: ['Sera'], keysecondary: [], comment: 'Sera', content: 'Known.', extensions: { rpgCategory: 'NPC' } } },
        });
        const id = book.data.entries[0].extensions.multihogStableId;
        const request = {
            scopeId: 'scope',
            mutationId: 'mutation-1',
            operations: [{ op: 'append', id, content: 'A new fact.' }],
        };
        expect(repository.commitEntries(request)).toMatchObject({ ok: true, idempotent: false, updated: [id] });
        expect(repository.commitEntries(request)).toMatchObject({ ok: true, idempotent: true, updated: [id] });
        expect(repository.readEntries([id])[0].entry.content.match(/A new fact/g)).toHaveLength(1);
        expect(() => repository.commitEntries({ ...request, operations: [{ op: 'delete', id }] }))
            .toThrow(LorebookMutationReuseError);

        expect(() => repository.commitEntries({
            scopeId: 'scope',
            mutationId: 'rollback',
            operations: [{ op: 'append', id, content: 'Must roll back.' }, { op: 'delete', id: 'NPC:999999' }],
        })).toThrow();
        expect(repository.readEntries([id])[0].entry.content).not.toContain('Must roll back.');
    });

    test('patch removes only requested extension keys, preserves stable IDs and rolls back malformed removals', () => {
        const book = bookWithEntry('Sera', 'Original');
        book.entries[0].extensions = { ...book.entries[0].extensions, removeMe: { old: true }, keepMe: { retained: true } };
        repository.replaceBook('Notes', book, { scopeId: 'scope-a' });
        const id = stableId(repository.getBook('Notes').entries[0]);
        for (const removeExtensions of ['removeMe', [null], Array(33).fill('removeMe')]) {
            expect(() => repository.commitEntries({ scopeId: 'scope-a', mutationId: `bad-${JSON.stringify(removeExtensions)}`,
                operations: [{ op: 'append', id, content: 'Must roll back.' }, { op: 'patch', id, removeExtensions }] })).toThrow();
            expect(repository.readEntries([id])[0].entry.content).toBe('Original');
        }
        repository.commitEntries({ scopeId: 'scope-a', mutationId: 'remove-key', operations: [{ op: 'patch', id,
            removeExtensions: ['removeMe', 'multihogStableId'], disabled: false }] });
        const entry = repository.readEntries([id])[0].entry;
        expect(entry.extensions).not.toHaveProperty('removeMe');
        expect(entry).toMatchObject({ disable: false, extensions: { multihogStableId: id, keepMe: { retained: true } } });
        changeLoreHistory(repository, 'undo', 'scope-a');
        expect(repository.readEntries([id])[0].entry.extensions.removeMe).toEqual({ old: true });
    });

    test('stores bounded affected-row change sets and restores them with undo and redo', () => {
        repository.replaceBook('Campaign_NPCs', bookWithEntry('Sera', 'Original'), { scopeId: 'scope-a' });
        const id = stableId(repository.getBook('Campaign_NPCs').entries[0]);
        const committed = repository.commitEntries({
            scopeId: 'scope-a', mutationId: 'history-pass',
            scopeState: { activeRouterKeys: [id], pinnedRouterKeys: [] },
            operations: [{ op: 'replace', id, content: 'Changed' }],
        });
        expect(committed).toMatchObject({ undoAvailable: true, affectedIds: [id] });
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');

        const undone = changeLoreHistory(repository, 'undo', 'scope-a');
        expect(undone).toMatchObject({ changed: true, direction: 'undo', affectedIds: [id] });
        expect(repository.readEntries([id])[0].entry.content).toBe('Original');
        expect(repository.getScopeState('scope-a').value).toEqual({});

        const redone = changeLoreHistory(repository, 'redo', 'scope-a');
        expect(redone).toMatchObject({ changed: true, direction: 'redo', affectedIds: [id] });
        expect(repository.readEntries([id])[0].entry.content).toBe('Changed');
        expect(repository.getScopeState('scope-a').value).toEqual({ activeRouterKeys: [id], pinnedRouterKeys: [] });
    });

    test('resolves created IDs inside the same atomic scope-state commit', () => {
        repository.replaceBook('Campaign_NPCs', { entries: {} }, { scopeId: 'scope-created' });
        const committed = repository.commitEntries({
            scopeId: 'scope-created',
            mutationId: 'create-and-activate',
            operations: [{
                op: 'create',
                book: 'Campaign_NPCs',
                entry: { comment: 'Sera', key: ['Sera'], content: 'A captain.', extensions: { rpgCategory: 'NPC' } },
            }],
            scopeState: {
                activeRouterKeys: ['$created:0'],
                pinnedRouterKeys: ['$created:0'],
                routerLog: [{ record: ['$created:0'] }],
            },
        });
        const createdId = committed.created[0].id;
        expect(createdId).toMatch(/^NPC:\d+$/);
        expect(repository.getScopeState('scope-created').value).toEqual({
            activeRouterKeys: [createdId],
            pinnedRouterKeys: [createdId],
            routerLog: [{ record: [createdId] }],
        });
        changeLoreHistory(repository, 'undo', 'scope-created');
        expect(repository.readEntries([createdId])).toEqual([]);
        expect(repository.getScopeState('scope-created').value).toEqual({});
        changeLoreHistory(repository, 'redo', 'scope-created');
        expect(repository.readEntries([createdId])).toHaveLength(1);
        expect(repository.getScopeState('scope-created').value.activeRouterKeys).toEqual([createdId]);
    });

    test('deletes campaign scope state, receipts, history, and book associations together', () => {
        repository.replaceBook('Campaign_NPCs', bookWithEntry('Sera', 'Known'), { scopeId: 'scope-delete' });
        const id = stableId(repository.getBook('Campaign_NPCs').entries[0]);
        repository.commitEntries({
            scopeId: 'scope-delete', mutationId: 'scope-delete-pass',
            operations: [{ op: 'replace', id, content: 'Changed' }],
            scopeState: { activeRouterKeys: [id] },
        });
        expect(repository.deleteScope('scope-delete')).toEqual({ deleted: true });
        expect(repository.getScopeState('scope-delete')).toEqual({ value: {}, revision: 0 });
        expect(repository.listHistory('scope-delete')).toEqual([]);
        expect(repository.database.prepare('SELECT count(*) AS count FROM scope_books WHERE scope_id = ?')
            .get('scope-delete').count).toBe(0);
        expect(repository.database.prepare('SELECT count(*) AS count FROM mutation_receipts WHERE scope_id = ?')
            .get('scope-delete').count).toBe(0);
    });

    test('accepts only bounded canonical lore scope state', () => {
        repository.replaceBook('Campaign_NPCs', bookWithEntry('Sera', 'Known'), { scopeId: 'scope-bounds' });
        const id = stableId(repository.getBook('Campaign_NPCs').entries[0]);
        repository.commitEntries({
            scopeId: 'scope-bounds', mutationId: 'bounded-state', operations: [],
            scopeState: {
                activeRouterKeys: [id, id, 'Campaign_NPCs::0', 'not-an-id'],
                campaignBooks: ['Campaign_NPCs', 'Campaign_NPCs'],
                routerLog: Array.from({ length: 300 }, (_, index) => ({ index, record: [id] })),
                injectedPrompt: 'must not persist',
            },
        });
        const state = repository.getScopeState('scope-bounds').value;
        expect(state.activeRouterKeys).toEqual([id]);
        expect(state.campaignBooks).toEqual(['Campaign_NPCs']);
        expect(state.routerLog).toHaveLength(250);
        expect(state.injectedPrompt).toBeUndefined();
    });

    test('saves ordinary scope changes with revisions without consuming Agent undo slots', () => {
        const first = repository.saveScopeState({
            scopeId: 'scope-ui', mutationId: 'scope-ui-1', expectedRevision: 0,
            state: { activeRouterKeys: ['NPC:1'] },
        });
        expect(first.scopeState).toEqual({ value: { activeRouterKeys: ['NPC:1'] }, revision: 1 });
        expect(repository.listHistory('scope-ui')).toEqual([]);
        expect(() => repository.saveScopeState({
            scopeId: 'scope-ui', mutationId: 'scope-ui-stale', expectedRevision: 0,
            state: { activeRouterKeys: ['NPC:2'] },
        })).toThrow(LorebookRevisionConflictError);
    });

    test('keeps five lore change sets and discards redo after a new pass', () => {
        repository.replaceBook('Campaign_NPCs', bookWithEntry('Sera', 'v0'), { scopeId: 'scope-a' });
        const id = stableId(repository.getBook('Campaign_NPCs').entries[0]);
        for (let index = 1; index <= 7; index++) {
            repository.commitEntries({
                scopeId: 'scope-a', mutationId: `pass-${index}`,
                operations: [{ op: 'replace', id, content: `v${index}` }],
            });
        }
        expect(repository.listHistory('scope-a')).toHaveLength(5);
        changeLoreHistory(repository, 'undo', 'scope-a');
        expect(repository.listHistory('scope-a').some(item => !item.applied)).toBe(true);
        repository.commitEntries({
            scopeId: 'scope-a', mutationId: 'new-tail', operations: [{ op: 'replace', id, content: 'new' }],
        });
        expect(repository.listHistory('scope-a').some(item => !item.applied)).toBe(false);
    });

    test('bounds idempotency receipts to the newest 100 mutations per campaign scope', () => {
        const book = repository.replaceBook('NPCs', {
            entries: { 0: { uid: 0, comment: 'Sera', content: '', extensions: { rpgCategory: 'NPC' } } },
        });
        const id = book.data.entries[0].extensions.multihogStableId;
        for (let index = 0; index < 105; index++) {
            repository.commitEntries({
                scopeId: 'bounded-scope',
                mutationId: `mutation-${index}`,
                operations: [{ op: 'replace', id, content: `revision ${index}` }],
            });
        }
        expect(repository.database.prepare(`SELECT count(*) AS count FROM mutation_receipts
            WHERE scope_id = ?`).get('bounded-scope').count).toBe(100);
        expect(repository.database.prepare(`SELECT 1 FROM mutation_receipts
            WHERE scope_id = ? AND mutation_id = ?`).get('bounded-scope', 'mutation-0')).toBeUndefined();
        expect(repository.database.prepare(`SELECT 1 FROM mutation_receipts
            WHERE scope_id = ? AND mutation_id = ?`).get('bounded-scope', 'mutation-104')).toBeTruthy();
    });

    test('repairs a dirty projection left by a publish failure', () => {
        repository.close();
        repository = new LorebookRepository(root, {
            importExisting: false,
            testHooks: { beforeProjectionPublish: () => { throw new Error('injected publish failure'); } },
        });
        const result = repository.replaceBook('Dirty', { entries: {} });
        expect(result.projection).toBe('dirty');
        expect(repository.getStatus()).toMatchObject({ writable: false, dirtyBooks: 1 });
        repository.close();
        repository = new LorebookRepository(root, { importExisting: false });
        expect(repository.getStatus()).toMatchObject({ writable: true, dirtyBooks: 0 });
        expect(JSON.parse(fs.readFileSync(path.join(root, 'worlds', 'Dirty.json'), 'utf8'))).toEqual({ entries: {} });
    });

    test('renames the existing book while preserving entry identity, scope, search, and undo/redo', () => {
        const initial = repository.replaceBook('Before', { ...bookWithEntry('Sera', 'Original Before text.'), name: 'Before' },
            { scopeId: 'rename-scope' });
        const id = stableId(initial.data.entries[0]);
        repository.replaceBook('Middle', { entries: {} }, { scopeId: 'rename-scope' });
        repository.attachBookToScope('other-scope', 'Before');
        repository.commitEntries({ scopeId: 'rename-scope', mutationId: 'edit-before-rename',
            operations: [{ op: 'replace', id, content: 'Edited Before text.' }],
            scopeState: { activeRouterKeys: [id], campaignBooks: ['Before'] } });
        const entryRevision = repository.readEntries([id])[0].revision;
        const request = { bookId: initial.bookId, expectedRevision: repository.getBookRevision('Before'),
            mutationId: 'rename-test', name: 'Zeta' };
        const renamed = repository.renameBook(request);
        expect(renamed).toMatchObject({ bookId: initial.bookId, oldName: 'Before', name: 'Zeta',
            revision: request.expectedRevision + 1, projection: 'current', data: { name: 'Zeta' } });
        expect(repository.renameBook(request)).toMatchObject({ bookId: initial.bookId, revision: renamed.revision });
        expect(() => repository.renameBook({ ...request, name: 'Other' })).toThrow(LorebookMutationReuseError);
        expect(() => repository.renameBook({ ...request, mutationId: 'stale-rename' })).toThrow(LorebookRevisionConflictError);
        expect(repository.readEntries([id])[0]).toMatchObject({ id, book: 'Zeta', revision: entryRevision,
            entry: { content: 'Edited Before text.' } });
        expect(repository.searchEntries('Edited', { scopeId: 'other-scope' })).toMatchObject([{ id, book: 'Zeta' }]);
        expect(repository.getScopeState('rename-scope').value).toMatchObject({ activeRouterKeys: [id], campaignBooks: ['Zeta'] });
        expect(fs.existsSync(path.join(root, 'worlds', 'Before.json'))).toBe(false);
        expect(fs.existsSync(path.join(root, 'worlds', 'Zeta.json'))).toBe(false);
        changeLoreHistory(repository, 'undo', 'rename-scope');
        expect(repository.readEntries([id])[0]).toMatchObject({ book: 'Zeta', entry: { content: 'Original Before text.' } });
        changeLoreHistory(repository, 'redo', 'rename-scope');
        expect(repository.readEntries([id])[0]).toMatchObject({ book: 'Zeta', entry: { content: 'Edited Before text.' } });
        expect(repository.getBookId('Zeta')).toBe(initial.bookId);
    });

    test('rename rolls back before commit and retries an interrupted projection without a second rename', () => {
        const original = repository.replaceBook('Original', bookWithEntry('Sera', 'Retained.'));
        const request = { bookId: original.bookId, name: 'Renamed', expectedRevision: original.revision, mutationId: 'rename-projection' };
        repository.testHooks.beforeDatabaseCommit = () => { throw new Error('before rename commit'); };
        expect(() => repository.renameBook(request)).toThrow('before rename commit');
        expect(repository.getBookId('Original')).toBe(original.bookId);
        expect(repository.getBook('Renamed')).toBeNull();
        delete repository.testHooks.beforeDatabaseCommit;
        repository.testHooks.beforeProjectionDelete = () => { throw new Error('before old projection deletion'); };
        expect(repository.renameBook(request)).toMatchObject({ projection: 'dirty', revision: 2 });
        expect(repository.getStatus().tombstones).toBe(1);
        delete repository.testHooks.beforeProjectionDelete;
        expect(repository.renameBook(request)).toMatchObject({ projection: 'current', revision: 2 });
        expect(fs.readdirSync(path.join(root, 'worlds'))).toEqual(['Renamed.json']);
    });

    test('rolls back the database and prepared projection when failure occurs before commit', () => {
        repository.close();
        repository = new LorebookRepository(root, {
            importExisting: false,
            testHooks: { beforeDatabaseCommit: () => { throw new Error('injected pre-commit failure'); } },
        });
        expect(() => repository.replaceBook('Never Committed', { entries: {} })).toThrow('injected pre-commit failure');
        expect(repository.getBook('Never Committed')).toBeNull();
        expect(fs.readdirSync(path.join(root, 'worlds'))).toEqual([]);
    });

    test('retires worlds/*.json projections for scoped books while keeping unscoped World Info projected', () => {
        repository.replaceBook('Native_Unscoped', bookWithEntry('Wren', 'Native World Info.'));
        expect(fs.existsSync(path.join(root, 'worlds', 'Native_Unscoped.json'))).toBe(true);
        repository.replaceBook('Campaign_Scoped', bookWithEntry('Sera', 'Campaign entry.'), { scopeId: 'campaign-1' });
        expect(fs.existsSync(path.join(root, 'worlds', 'Campaign_Scoped.json'))).toBe(false);
        expect(repository.getStatus().dirtyBooks).toBe(0);
        // Attaching an existing unscoped book to a campaign scope retires its worlds/*.json projection.
        repository.attachBookToScope('campaign-1', 'Native_Unscoped');
        expect(fs.existsSync(path.join(root, 'worlds', 'Native_Unscoped.json'))).toBe(false);
        expect(repository.getBook('Native_Unscoped', { unscopedOnly: true })).toBeNull();
        expect(repository.getBook('Native_Unscoped')).not.toBeNull();
    });

    test('uses a tombstone until a deleted projection is removed', () => {
        repository.replaceBook('Delete Me', { entries: {} });
        repository.testHooks.beforeProjectionDelete = () => { throw new Error('injected delete failure'); };
        expect(repository.deleteBook('Delete Me')).toMatchObject({ deleted: true, projection: 'dirty' });
        expect(repository.getStatus().tombstones).toBe(1);
        repository.close();
        repository = new LorebookRepository(root, { importExisting: false });
        expect(repository.getStatus().tombstones).toBe(0);
        expect(fs.existsSync(path.join(root, 'worlds', 'Delete Me.json'))).toBe(false);
    });

    test('verifies restores and quarantines the displaced lorebook database', async () => {
        repository.replaceBook('Before', bookWithEntry('Sera', 'backup value'));
        const backup = await createLorebookBackup(repository, 'manual');
        repository.replaceBook('After', bookWithEntry('Mara', 'live value'));

        const result = await restoreLorebookBackup(root, backup.name, () => {
            repository.close();
            repository = null;
        });

        expect(result.verification.healthy).toBe(true);
        expect(fs.existsSync(path.join(result.quarantineDirectory, 'user-state.sqlite3'))).toBe(true);
        repository = new LorebookRepository(root, { importExisting: false });
        expect(repository.getBook('Before')).toBeTruthy();
        expect(repository.getBook('After')).toBeNull();
    });

    test('upgrades a pre-v4 SQLite database lacking parent_id, search_fields, role and map tables', () => {
        repository.close();
        repository = null;
        const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-legacy-v3-'));
        try {
            const dbPath = path.join(legacyRoot, 'user-state.sqlite3');
            const db = new DatabaseSync(dbPath);
            db.exec(`
                CREATE TABLE lorebook_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
                CREATE TABLE lorebooks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    metadata_json TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1,
                    projection_dirty INTEGER NOT NULL DEFAULT 0,
                    projected_revision INTEGER NOT NULL DEFAULT 1,
                    projection_checksum TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                ) STRICT;
                CREATE TABLE entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    public_id TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    id_prefix TEXT NOT NULL,
                    lorebook_id INTEGER NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
                    uid INTEGER NOT NULL,
                    category TEXT NOT NULL,
                    label TEXT NOT NULL,
                    normalized_label TEXT NOT NULL,
                    content TEXT NOT NULL,
                    search_keywords TEXT NOT NULL DEFAULT '',
                    extra_json TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    UNIQUE (lorebook_id, uid)
                ) STRICT;
                CREATE VIRTUAL TABLE entry_fts USING fts5(public_id, label, content, search_keywords, content=entries, content_rowid=id);
                INSERT INTO lorebooks(id, name, metadata_json, created_at, updated_at) VALUES (1, 'LegacyBook', '{}', 1, 1);
                INSERT INTO entries(id, public_id, id_prefix, lorebook_id, uid, category, label, normalized_label, content, extra_json, created_at, updated_at)
                VALUES (1, 'NPC:1', 'NPC', 1, 0, 'NPC', 'Sera', 'sera', '[CORE]\nSpecies: Human\n[/CORE]\nArrived.', '{"extensions":{"rpgCategory":"NPC","multihogStableId":"NPC:1"}}', 1, 1);
            `);
            db.close();
            const upgraded = new LorebookRepository(legacyRoot, { importExisting: false });
            try {
                expect(upgraded.listBooks().map(book => book.name)).toEqual(['LegacyBook']);
                const [row] = upgraded.readEntries(['NPC:1']);
                expect(row.fields).toEqual([{ key: 'Species', value: 'Human' }]);
                expect(row.entry.content).toBe('Arrived.');
                expect(upgraded.searchEntries('Human', { bookNames: ['LegacyBook'] })).toHaveLength(1);
                expect(upgraded.verifySearchIndex()).toBe(true);
            } finally {
                upgraded.close();
            }
        } finally {
            fs.rmSync(legacyRoot, { recursive: true, force: true });
        }
    });
});

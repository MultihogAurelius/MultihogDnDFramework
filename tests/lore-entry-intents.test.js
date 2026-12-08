import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('captured lore entry intents', () => {
    let root, app, chats, lore, state, chat, id;
    const directories = () => ({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') });
    function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories(), { reconcileProjections: false }); state = new MultihogRepository(root); }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function request(action = 'edit', fields = { content: 'Updated captain.' }, mutationId = 'entry-edit') {
        const target = lore.readEntriesForEditing([id], chat.chatId).targets[0];
        return { chatId: chat.chatId, scopeId: chat.chatId, entryId: id, bookId: target.bookId,
            expectedEntryRevision: target.revision, expectedBookRevision: target.bookRevision,
            expectedScopeRevision: lore.getScopeState(chat.chatId).revision, action, mutationId,
            ...(action === 'edit' ? { fields } : {}) };
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-entry-intent-')); open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Entry editor', mutationId: 'chat' });
        const book = lore.replaceBook('Human-readable name', { entries: { 0: { uid: 0, comment: 'Sera', key: ['Sera'],
            content: 'Original captain.', custom: { unknown: 'keep' }, extensions: { rpgCategory: 'NPC', unknown: 'keep' } } } }, { scopeId: chat.chatId });
        id = book.data.entries[0].extensions.multihogStableId;
        lore.saveScopeState({ scopeId: chat.chatId, mutationId: 'scope', expectedRevision: 0, state: {
            activeRouterKeys: [id], activeWorldKeys: [id], pinnedRouterKeys: [id], keywordActivatedKeys: [id], routerLog: [{ reason: 'Keep log' }],
        } });
    });
    afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

    test('edit-target reads are scoped and optional; edits preserve unknown fields and have compact idempotent results', () => {
        const beforeScope = lore.getScopeState(chat.chatId), before = lore.getBook('Human-readable name');
        const inspected = lore.readEntriesForEditing([id], chat.chatId);
        expect(inspected.targets[0]).toMatchObject({ id, revision: 1, bookRevision: 1 });
        expect(lore.readEntries([id])[0].bookId).toBeUndefined();
        expect(() => lore.readEntriesForEditing([id], 'foreign')).toThrow();
        expect(lore.getBook('Human-readable name')).toEqual(before);
        const input = request('edit', { label: 'Captain Sera', keys: ['Captain', 'Sera'], content: 'Updated captain.' });
        const result = state.commitLoreEntryIntent(input, lore);
        expect(result).toMatchObject({ ok: true, entryId: id, action: 'edit', mutationId: input.mutationId, bookRevision: 2, undoAvailable: true });
        state.commitLoreEntryIntent(input, lore);
        const entry = lore.readEntries([id])[0];
        expect(entry.entry).toMatchObject({ comment: 'Captain Sera', content: 'Updated captain.', key: ['Captain', 'Sera'],
            custom: { unknown: 'keep' }, extensions: { unknown: 'keep', multihogStableId: id } });
        expect(lore.getScopeState(chat.chatId)).toEqual(beforeScope); expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(lore.searchEntries('Updated captain', { scopeId: chat.chatId })).toHaveLength(1);
        const receipt = state.database.prepare('SELECT response_json FROM multihog_generation_receipts WHERE mutation_id = ?').get(input.mutationId);
        expect(receipt.response_json).not.toMatch(/Original captain|Updated captain|Keep log/);
        expect(receipt.response_json.length).toBeLessThan(1024);
        expect(() => state.commitLoreEntryIntent({ ...input, fields: { content: 'Different retry' } }, lore)).toThrow();
    });

    test('deletion removes only matching scope IDs and undo retains compact-ID relationship data', () => {
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'relations', operations: [{ type: 'set', path: 'npcRelationshipValues', value: { [id]: { friendship: 7, affection: 1 } } }] });
        const tracker = state.getStoredComponent('campaign', chat.chatId, 'tracker');
        const input = request('delete', undefined, 'entry-delete');
        state.commitLoreEntryIntent(input, lore); state.commitLoreEntryIntent(input, lore);
        expect(lore.readEntries([id])).toEqual([]);
        const scope = lore.getScopeState(chat.chatId);
        for (const key of ['activeRouterKeys', 'activeWorldKeys', 'pinnedRouterKeys', 'keywordActivatedKeys']) expect(scope.value[key]).toEqual([]);
        expect(scope.value.routerLog).toEqual([{ reason: 'Keep log' }]);
        expect(state.getStoredComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        lore.commitHistory({ scopeId: chat.chatId, action: 'undo', expectedRevision: lore.inspectHistory(chat.chatId).revision, mutationId: 'undo-delete' });
        expect(lore.readEntries([id])).toHaveLength(1); expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([id]);
        expect(state.getStoredComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
    });

    test('stale revisions, foreign/moved/shared books and snapshot payloads fail closed', () => {
        const input = request(), before = lore.getBook('Human-readable name');
        for (const changed of [{ bookId: input.bookId + 1 }, { expectedBookRevision: 99 }, { expectedEntryRevision: 99 },
            { expectedScopeRevision: 99 }, { scopeId: 'foreign' }, { scopeState: {} }, { fields: { extensions: {} } },
            { fields: { keys: Array(7).fill('alias') } }, { fields: { label: '' } }, { fields: { content: 'x'.repeat(1024 * 1024 + 1) } }]) {
            expect(() => state.commitLoreEntryIntent({ ...input, ...changed }, lore)).toThrow();
        }
        lore.attachBookToScope('foreign', 'Human-readable name');
        expect(() => state.commitLoreEntryIntent(input, lore)).toThrow(expect.objectContaining({ code: 'ENTRY_BOOK_SHARED' }));
        expect(lore.getBook('Human-readable name')).toEqual(before); expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('generic edits cannot bypass private map ownership or delete mapped locations', () => {
        const content = '[CORE]Keep[/CORE]\n[MAP]\n{"version":3,"site":"Ward","areas":[],"assets":[]}\n[/MAP]';
        lore.replaceBook('Maps', { entries: { 0: { uid: 0, comment: 'Ward', content, extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        id = lore.catalog({ scopeId: chat.chatId }).find(row => row.category === 'LOC').id;
        expect(() => state.commitLoreEntryIntent(request('delete'), lore)).toThrow(expect.objectContaining({ code: 'MAP_DETACH_REQUIRED' }));
        expect(() => state.commitLoreEntryIntent(request('edit', { content: content + '\n[MAP]extra[/MAP]' }), lore)).toThrow(expect.objectContaining({ code: 'MAP_EDITOR_REQUIRED' }));
        expect(() => state.commitLoreEntryIntent(request('edit', { label: 'New ward' }), lore)).toThrow(expect.objectContaining({ code: 'MAP_DETACH_REQUIRED' }));
        expect(state.commitLoreEntryIntent(request('edit', { content: 'New chronicle.', entityFields: { Overview: 'Keep' } }), lore).ok).toBe(true);
        expect(lore.readEntries([id])[0].renderedCore).toBe('Keep');
        expect(lore.getMap(id)?.document?.site).toBe('Ward');
    });

    test('pre-commit failure rolls back scope, entry, undo and receipts; acknowledgement survives primary corruption', async () => {
        const input = request('delete', undefined, 'recover-entry-delete'), before = lore.getBook('Human-readable name'), scope = lore.getScopeState(chat.chatId);
        state.testHooks.beforeCommit = () => { throw new Error('injected entry failure'); };
        expect(() => state.commitLoreEntryIntent(input, lore)).toThrow('injected entry failure'); delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human-readable name')).toEqual(before); expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(state.database.prepare('SELECT count(*) n FROM multihog_generation_receipts WHERE mutation_id = ?').get(input.mutationId).n).toBe(0);
        await maintainRecoveryBases(chats); state.commitLoreEntryIntent(input, lore);
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable entry database');
        recoverUserStateDatabase(directories()); open();
        expect(state.commitLoreEntryIntent(input, lore)).toMatchObject({ entryId: id, action: 'delete' });
        expect(lore.readEntries([id])).toEqual([]); expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([]);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('scoped entry intents stay current without worlds/*.json projections and retry idempotently without duplicating history', () => {
        const input = request(); lore.testHooks.beforeProjectionPublish = () => { throw new Error('injected publish failure'); };
        expect(state.commitLoreEntryIntent(input, lore)).toMatchObject({ projection: { healthy: true, dirtyBooks: 0 } });
        expect(lore.readEntries([id])[0].entry.content).toBe('Updated captain.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        delete lore.testHooks.beforeProjectionPublish;
        expect(state.commitLoreEntryIntent(input, lore)).toMatchObject({ entryId: id, bookRevision: 2 });
        expect(lore.getStatus().dirtyBooks).toBe(0); expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('scoped manual NPC relationship intents', () => {
    let root, directories, app, chats, state, lore, chat, entryId;
    const close = () => { state.close(); chats.close(); lore.close(); app.close(); };
    const open = () => { app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); state = new MultihogRepository(root); };
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'npc-relationships-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true })); open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Relationships', mutationId: 'chat' });
        entryId = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'npc', operations: [{ op: 'create', book: 'People', category: 'NPC',
            entry: { uid: 0, comment: 'Sera', key: ['Captain'], content: 'PRIVATE BODY MUST NOT LEAK' } }] }).created[0].id;
    });
    afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
    const inspect = (overrides = {}) => state.readNpcRelationship({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, entryId, ...overrides }, chats);
    const request = (operation = { type: 'set', field: 'friendship', value: 25 }) => ({ inspection: inspect().inspection, operation, loadToken: chat.loadToken, mutationId: crypto.randomUUID() });
    const commit = body => state.commitNpcRelationship(body, chats);
    const tracker = () => state.getComponent('campaign', chat.chatId, 'tracker');
    test('inspection is metadata-only, scoped and bound to a successful load', () => {
        const view = inspect(); expect(view.relationship).toEqual({ friendship: 0, affection: 0 });
        expect(JSON.stringify(view)).not.toMatch(/PRIVATE|Captain|Sera|content|payload/);
        expect(() => inspect({ loadToken: '' })).toThrow(); expect(() => inspect({ expectedRevision: chat.revision + 1 })).toThrow();
        const foreign = lore.commitEntries({ scopeId: 'other', mutationId: 'foreign', operations: [{ op: 'create', book: 'Other', category: 'NPC', entry: { uid: 0, comment: 'Other', content: 'Other' } }] }).created[0].id;
        expect(() => inspect({ entryId: foreign })).toThrow(expect.objectContaining({ code: 'NPC_ENTRY_UNAVAILABLE' }));
    });
    test('one field and its manual audit record commit together without touching memo, lore or other NPCs', () => {
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: tracker().revision,
            mutationId: 'seed', operations: [{ type: 'set', path: 'currentMemo', value: 'PRESERVE' },
                { type: 'set', path: 'npcRelationshipValues', value: { [entryId]: { friendship: 1, affection: 7 }, 'NPC:999': { friendship: 9 } } }] });
        const body = request(), result = commit(body);
        expect(result).toMatchObject({ component: 'tracker', scopeId: chat.chatId, affectedIds: [entryId], entryId });
        expect(result.value).toMatchObject({ currentMemo: 'PRESERVE', npcRelationshipValues: { [entryId]: { friendship: 25, affection: 7 }, 'NPC:999': { friendship: 9 } } });
        expect(result.value.npcRelationshipLog[entryId][0]).toMatchObject({ field: 'friendship', delta: 24, newValue: 25, source: 'manual' });
        expect(commit(body)).toEqual(result); expect(lore.readEntries([entryId])[0].entry.content).toBe('PRIVATE BODY MUST NOT LEAK');
    });
    test('stale tracker, entry, scope and forged range inspections fail without writes', () => {
        const body = request(); commit(request({ type: 'set', field: 'affection', value: 3 }));
        expect(() => commit(body)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const before = tracker();
        for (const field of ['entryRevision', 'scopeRevision', 'campaignRevision', 'max']) {
            const input = request(); input.inspection[field]++;
            expect(() => commit(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        }
        expect(tracker()).toEqual(before);
    });
    test('invalid operations reject before any write and audit history is bounded', () => {
        const before = tracker();
        for (const operation of [{ type: 'set', field: 'name', value: 2 }, { type: 'set', field: 'friendship', value: 10001 },
            { type: 'set', field: 'friendship', value: 1.5 }, { type: 'clear-log', value: {} }]) expect(() => commit(request(operation))).toThrow();
        expect(() => commit({ ...request(), loadToken: '' })).toThrow(expect.objectContaining({ status: 428 }));
        expect(tracker()).toEqual(before);
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: before.revision, mutationId: 'logs',
            operations: [{ type: 'set', path: `npcRelationshipLog.${entryId}`, value: Array.from({ length: 110 }, (_, i) => ({ timestamp: i, field: 'friendship', delta: 1, newValue: 1, source: 'manual' })) }] });
        expect(commit(request()).value.npcRelationshipLog[entryId]).toHaveLength(100);
    });
    test('clear-log changes only the named log and is idempotent', () => {
        commit(request()); const before = tracker().value.npcRelationshipValues;
        const body = request({ type: 'clear-log' }), result = commit(body);
        expect(result.value.npcRelationshipLog[entryId]).toBeUndefined();
        expect(result.value.npcRelationshipValues).toEqual(before); expect(commit(body)).toEqual(result);
    });
    test('fault rollback, lost acknowledgement, restart and corrupt-primary replay retain one acknowledged result', async () => {
        await maintainRecoveryBases(chats); const body = request();
        const before = tracker(); state.testHooks.beforeCommit = () => { throw new Error('rollback relationship'); };
        expect(() => commit(body)).toThrow('rollback relationship'); expect(tracker()).toEqual(before);
        delete state.testHooks.beforeCommit; state.testHooks.afterCommit = () => { throw new Error('lost relationship ack'); };
        expect(() => commit(body)).toThrow('lost relationship ack'); state.close(); state = new MultihogRepository(root);
        const saved = commit(body); close(); open(); expect(commit(body)).toEqual(saved);
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable relationship database'); recoverUserStateDatabase(directories); open();
        expect(commit(body)).toEqual(saved); expect(tracker().value.npcRelationshipLog[entryId]).toHaveLength(1);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
});

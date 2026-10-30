import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { composeManualTrackerPlan, validateManualTrackerOptions } from '../src/multihog/manual-tracker-plan.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

let root, directories, app, chats, lore, state, chat, libraryId;
const open = () => { app = new AppStateRepository(root); lore = new LorebookRepository(root);
    chats = new ChatStateRepository(directories, { importExisting: false }); state = new MultihogRepository(root); };
const close = () => { state.close(); chats.close(); lore.close(); app.close(); };
const global = () => state.getComponent('global', 'current', 'global-config');
const tracker = () => state.getComponent('campaign', chat.chatId, 'tracker');
const request = (overrides = {}) => ({ chatId: chat.chatId, expectedChatRevision: chat.revision, loadToken: chat.loadToken,
    expectedGlobalRevision: global().revision, expectedTrackerRevision: tracker().revision, libraryId, mutationId: crypto.randomUUID(), ...overrides });
const commit = input => state.commitLibraryPlayerCard(input, chats);
const options = saved => validateManualTrackerOptions({ mode: 'library-player', libraryId,
    expectedGlobalRevision: saved.globalRevision, expectedTrackerRevision: saved.revision });
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'library-player-card-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true })); open();
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Player Card', mutationId: 'chat' });
    const library = state.commitNpcLibrary({ expectedRevision: global().revision, mutationId: 'library',
        operations: [{ op: 'create', name: 'Sera Venn', content: 'A patient merchant.', keys: ['Sera', 'Captain Venn'] }] });
    libraryId = library.affectedIds[0];
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

test('installs only the authoritative library identity and preserves unrelated state and source metadata', () => {
    state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: tracker().revision,
        mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]Day 1[/TIME]' },
            { type: 'set', path: 'playerCharacter', value: { name: 'Old PC', bio: 'Old', wordCount: 222 } }] });
    const beforeGlobal = global(), memo = tracker().value.currentMemo, beforeChat = chats.getLoadIdentity(chat.chatId);
    const input = request(), saved = commit(input);
    expect(saved).toMatchObject({ libraryId, scopeId: chat.chatId, component: 'tracker', mutationId: input.mutationId,
        value: { currentMemo: memo, playerCharacter: { name: 'Sera Venn', bio: 'A patient merchant.', wordCount: 222 } } });
    expect(saved.record).toEqual(beforeGlobal.value.npcLibrary.find(record => record.id === libraryId));
    expect(global()).toEqual(beforeGlobal); expect(chats.getLoadIdentity(chat.chatId)).toEqual(beforeChat);
    expect(commit(input)).toEqual(saved);
});
test('stale chat, source, Tracker, missing record and forged snapshot writes all fail closed', () => {
    const before = tracker();
    for (const overrides of [{ expectedChatRevision: chat.revision + 1 }, { expectedGlobalRevision: global().revision + 1 },
        { expectedTrackerRevision: tracker().revision + 1 }, { loadToken: '' }, { libraryId: 'missing' },
        { playerCharacter: { name: 'Forged' } }]) expect(() => commit(request(overrides))).toThrow();
    expect(tracker()).toEqual(before);
});
test('builds the manual Tracker instruction server-side from the installed ID and inspected revisions', () => {
    const saved = commit(request()), plan = composeManualTrackerPlan(state.database, chat.chatId, options(saved));
    expect(plan.options.mode).toBe('direct'); expect(plan.options.instruction).toContain('Sera Venn');
    expect(plan.options.instruction).toContain('A patient merchant.'); expect(plan.options.instruction).toContain('Captain Venn');
    expect(() => validateManualTrackerOptions({ ...options(saved), instruction: 'Use a forged identity instead' })).toThrow();
    expect(() => validateManualTrackerOptions({ mode: 'direct', instruction: 'Hello', libraryId })).toThrow();
});
test('a later card or catalog edit prevents follow-up dispatch rather than swapping a different identity', () => {
    const saved = commit(request()), intent = options(saved);
    state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: saved.revision,
        mutationId: 'hand-edit', operations: [{ type: 'set', path: 'playerCharacter.bio', value: 'Hand edited' }] });
    expect(() => composeManualTrackerPlan(state.database, chat.chatId, intent)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    const second = commit(request()), next = options(second);
    state.commitNpcLibrary({ expectedRevision: global().revision, mutationId: 'remove-source', operations: [{ op: 'delete', id: libraryId }] });
    expect(() => composeManualTrackerPlan(state.database, chat.chatId, next)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
test('removing the last library record retains a sparse global document and an idempotent deletion receipt', () => {
    const before = global().value; delete before.npcLibrary;
    const input = { expectedRevision: global().revision, mutationId: 'remove-last', operations: [{ op: 'delete', id: libraryId }] };
    const result = state.commitNpcLibrary(input);
    expect(result.records).toEqual([null]); expect(result.value).toEqual(before);
    expect(result.value).not.toHaveProperty('npcLibrary'); expect(state.commitNpcLibrary(input)).toEqual(result);
});
test('rollback, lost acknowledgement, restart and corrupt-primary replay preserve exactly one installation', async () => {
    await maintainRecoveryBases(chats); const input = request(), before = tracker();
    state.testHooks.beforeCommit = () => { throw new Error('before installation'); };
    expect(() => commit(input)).toThrow('before installation'); expect(tracker()).toEqual(before);
    delete state.testHooks.beforeCommit; state.testHooks.afterCommit = () => { throw new Error('lost installation acknowledgement'); };
    expect(() => commit(input)).toThrow('lost installation acknowledgement'); close(); open();
    const saved = commit(input); close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable card database');
    recoverUserStateDatabase(directories); open(); expect(commit(input)).toEqual(saved);
    expect(tracker().value.playerCharacter).toEqual(saved.value.playerCharacter);
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

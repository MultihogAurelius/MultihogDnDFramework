import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
let root, directories, app, chats, state, chat, lore;
function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(directories, { importExisting: false }); state = new MultihogRepository(root); }
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function input(values, mutationId = crypto.randomUUID()) {
    const view = state.inspectNpcCardPreferences({ chatId: chat.chatId });
    return { chatId: chat.chatId, expectedChatRevision: view.chatRevision, expectedGlobalRevision: view.revisions['global-config'],
        expectedCampaignRevision: view.revisions['campaign-config'], expectedTrackerRevision: view.revisions.tracker, mutationId, values };
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'npc-card-preferences-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Cards', mutationId: 'create', messages: [] });
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test('inspection exposes only primitive preferences and exact immutable component revisions', () => {
    const view = state.inspectNpcCardPreferences({ chatId: chat.chatId });
    expect(view).toMatchObject({ chatId: chat.chatId, chatRevision: chat.revision, revisions: { 'global-config': 0, 'campaign-config': 0, tracker: 0 }, preferences: { npcRelationshipMax: 150 } });
    expect(Object.values(view.preferences).every(value => ['number', 'boolean', 'string'].includes(typeof value))).toBe(true);
    expect(view).not.toHaveProperty('currentMemo');
});
test('global preferences, campaign bars and tracker scale roll back or commit together without global instruction copies', () => {
    const request = input({ npcMajorWords: 333, npcMinorWords: 111, npcPortraits: false, npcRelationshipBars: true, npcRelationshipMax: 300 });
    const before = state.bootstrap(chat.chatId);
    state.testHooks = { beforeCommit() { throw new Error('NPC atomic rollback'); } };
    expect(() => state.commitNpcCardPreferences(request)).toThrow('NPC atomic rollback'); expect(state.bootstrap(chat.chatId)).toEqual(before); state.testHooks = {};
    const result = state.commitNpcCardPreferences(request);
    expect(result).toMatchObject({ ok: true, preferences: request.values, revisions: { 'global-config': 1, 'campaign-config': 1, tracker: 1 } });
    expect(state.getComponent('global', 'current', 'global-config').value).not.toHaveProperty('routerModules');
    expect(state.getComponent('campaign', chat.chatId, 'tracker').value).toEqual({ npcRelationshipMax: 300 });
    expect(state.commitNpcCardPreferences(request)).toEqual(result);
    expect(() => state.commitNpcCardPreferences({ ...request, values: { npcMajorWords: 444 } })).toThrow();
});
test('changing the configured new-chat default does not silently rescale the inspected existing campaign', () => {
    state.commitNpcCardPreferences(input({ npcRelationshipMaxDefault: 300 }));
    expect(state.inspectNpcCardPreferences({ chatId: chat.chatId }).preferences).toMatchObject({ npcRelationshipMaxDefault: 300, npcRelationshipMax: 150 });
});
test.each(['expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'expectedTrackerRevision'])('stale %s prevents all changes', key => {
    const request = input({ npcRelationshipBars: true, npcMajorWords: 300, npcRelationshipMax: 200 });
    expect(() => state.commitNpcCardPreferences({ ...request, [key]: request[key] + 1 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(state.inspectNpcCardPreferences({ chatId: chat.chatId }).preferences).toMatchObject({ npcRelationshipBars: false, npcMajorWords: 225, npcRelationshipMax: 150 });
});
test.each([{ npcMajorWords: 0 }, { npcRelationshipMax: 9 }, { npcRelationshipBars: 'true' }, { npcAddAsIsMode: 'unknown' }, { currentMemo: 'forbidden' }])('invalid owning values reject without partial writes: %j', values => {
    expect(() => state.commitNpcCardPreferences(input({ npcMinorWords: 200, ...values }))).toThrow(expect.objectContaining({ code: 'INVALID_NPC_CARD_PREFERENCES' }));
    expect(state.getComponent('global', 'current', 'global-config').revision).toBe(0);
});
test('lost acknowledgement, restart and corruption recovery retain all preference authorities and the original receipt', async () => {
    const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other', messages: [] });
    await maintainRecoveryBases(chats);
    const request = input({ npcMajorWords: 400, npcRelationshipBars: true, npcRelationshipMax: 250 });
    state.testHooks = { afterCommit() { throw new Error('NPC lost acknowledgement'); } };
    expect(() => state.commitNpcCardPreferences(request)).toThrow('NPC lost acknowledgement'); state.testHooks = {};
    const saved = state.commitNpcCardPreferences(request); close(); open(); expect(state.commitNpcCardPreferences(request)).toEqual(saved);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable NPC preference database'); recoverUserStateDatabase(directories); open();
    expect(state.commitNpcCardPreferences(request)).toEqual(saved);
    expect(state.inspectNpcCardPreferences({ chatId: other.chatId }).preferences).toMatchObject({ npcMajorWords: 400, npcRelationshipBars: false, npcRelationshipMax: 150 });
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});
test('active generation rejects mixed preference edits and leaves every component unchanged', () => {
    const request = input({ npcMajorWords: 400, npcRelationshipMax: 200 });
    const profile = state.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'fixture' }, secretRefs: {}, expectedRevision: 0, mutationId: 'profile' });
    chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'generation', userMessage: { is_user: true, mes: 'Wait.' }, profileId: profile.id });
    const current = input(request.values);
    expect(() => state.commitNpcCardPreferences(current)).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
    expect(state.getComponent('global', 'current', 'global-config').value).not.toHaveProperty('npcMajorWords');
});

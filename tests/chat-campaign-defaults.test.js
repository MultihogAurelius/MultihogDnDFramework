import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

let root, directories, app, lore, chats, state;
function open() {
    app = new AppStateRepository(root);
    lore = new LorebookRepository(root);
    chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
    state = new MultihogRepository(root);
}
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function setDefault(value) {
    return state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
        expectedRevision: state.getComponent('global', 'current', 'global-config').revision,
        mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: 'npcRelationshipMaxDefault', value }] });
}
function setNarratorDefaults(value) {
    return state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
        expectedRevision: state.getComponent('global', 'current', 'global-config').revision,
        mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: 'narratorDefaults', value }] });
}
function request(overrides = {}) {
    return { chatId: crypto.randomUUID(), kind: 'character', ownerKey: 'fixture', name: crypto.randomUUID(),
        mutationId: crypto.randomUUID(), messages: [{ is_user: false, mes: 'A first scene.' }], ...overrides };
}
function scale(chatId) { return state.inspectNpcCardPreferences({ chatId }).preferences.npcRelationshipMax; }
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-campaign-defaults-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open();
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

test.each(['character', 'group'])('%s creation captures its configured scale with committed component revisions', kind => {
    setDefault(300);
    const global = state.getComponent('global', 'current', 'global-config');
    const input = request({ kind }), result = chats.createChat(input);
    expect(result.componentRevisions).toEqual({ tracker: 1 });
    expect(state.getComponent('campaign', result.chatId, 'tracker')).toMatchObject({ revision: 1, value: { npcRelationshipMax: 300 } });
    expect(state.getComponent('global', 'current', 'global-config')).toEqual(global);
    const events = state.database.prepare('SELECT event_type, component_revisions_json FROM multihog_lifecycle_events WHERE mutation_id = ? ORDER BY sequence').all(input.mutationId);
    expect(events.map(row => row.event_type)).toEqual(['campaign:changed', 'chat:committed']);
    for (const event of events) expect(JSON.parse(event.component_revisions_json)).toEqual({ tracker: 1 });
});

test('factory scales remain sparse and existing campaigns never inherit later default changes', () => {
    const implicit = chats.createChat(request());
    setDefault(300);
    const first = chats.createChat(request());
    setDefault(400);
    const second = chats.createChat(request());
    expect([scale(implicit.chatId), scale(first.chatId), scale(second.chatId)]).toEqual([150, 300, 400]);
    expect(state.getComponent('campaign', implicit.chatId, 'tracker').revision).toBe(0);
    setDefault(150);
    const factory = chats.createChat(request());
    expect(factory).not.toHaveProperty('componentRevisions');
    expect(state.getComponent('campaign', factory.chatId, 'tracker').revision).toBe(0);
});

test('new character and group chats capture narrator defaults while existing chats and branches keep their own choices', () => {
    const original = chats.createChat(request());
    setDefault(300);
    setNarratorDefaults({ narrativePacing: 'shorter_outputs', rngEnabled: false, npcRelationshipBars: true,
        syspromptModules: { quests: false, party_bench: false } });
    const first = chats.createChat(request());
    expect(first.componentRevisions).toEqual({ tracker: 1, 'campaign-config': 1 });
    setNarratorDefaults({ narrativePacing: 'downtime' });
    close(); open();
    const next = chats.createChat(request({ kind: 'group' }));
    const branch = chats.branchChat({ sourceChatId: first.chatId, throughMessageId: first.createdMessageIds[0],
        targetChatId: crypto.randomUUID(), name: 'Narrator branch', expectedRevision: first.revision,
        loadToken: first.loadToken, mutationId: crypto.randomUUID() });
    const campaign = chatId => state.getStoredComponent('campaign', chatId, 'campaign-config');
    expect(campaign(original.chatId).revision).toBe(0);
    expect(campaign(next.chatId).value).toEqual({ narrativePacing: 'downtime' });
    for (const id of [first.chatId, branch.chatId]) expect(campaign(id).value).toMatchObject({
        narrativePacing: 'shorter_outputs', rngEnabled: false, npcRelationshipBars: true,
        modules: { party: true, 'benched party': false },
        syspromptModules: { quests: false, party_bench: false, CYOA_mode: true },
    });
});

test.each([150, 300])('branches inherit source scale %s instead of the current new-chat default', initial => {
    setDefault(initial);
    const source = chats.createChat(request());
    setDefault(400);
    const messageId = chats.getChat(source.chatId).messages[0].message_id;
    const branch = chats.branchChat({ sourceChatId: source.chatId, throughMessageId: messageId,
        targetChatId: crypto.randomUUID(), name: 'Branch', expectedRevision: source.revision,
        loadToken: source.loadToken, mutationId: crypto.randomUUID() });
    expect(scale(source.chatId)).toBe(initial);
    expect(scale(branch.chatId)).toBe(initial);
    expect(scale(chats.createChat(request()).chatId)).toBe(400);
});

test.each(['beforeRedo', 'afterRedo', 'beforeCommit'])('%s failure leaves no partial chat, owner, message or tracker', hook => {
    setDefault(300);
    const input = request();
    chats.testHooks = { [hook]() { throw new Error('creation fault'); } };
    expect(() => chats.createChat(input)).toThrow('creation fault');
    for (const table of ['chats', 'chat_owners', 'chat_messages']) {
        expect(chats.database.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(0);
    }
    expect(state.database.prepare("SELECT count(*) AS n FROM multihog_components WHERE scope_type = 'campaign' AND scope_id = ?").get(input.chatId).n).toBe(0);
    chats.testHooks = {};
    expect(scale(chats.createChat(input).chatId)).toBe(300);
});

test('lost acknowledgement and restart retry a server-allocated chat ID without recapturing defaults', () => {
    setDefault(300);
    const input = request({ chatId: undefined });
    chats.testHooks = { afterCommit() { throw new Error('lost creation acknowledgement'); } };
    expect(() => chats.createChat(input)).toThrow('lost creation acknowledgement');
    chats.testHooks = {};
    const id = chats.database.prepare('SELECT id FROM chats').get().id;
    setDefault(400);
    const retried = chats.createChat(input);
    expect(retried.chatId).toBe(id); expect(scale(id)).toBe(300);
    close(); open();
    expect(chats.createChat(input)).toEqual(retried);
    expect(chats.database.prepare('SELECT count(*) AS n FROM chats').get().n).toBe(1);
    expect(fs.readdirSync(directories.chats, { recursive: true }).filter(name => name.endsWith('.jsonl'))).toHaveLength(1);
});

test('verified-base corruption recovery replays acknowledged creation and its captured scale once', async () => {
    setDefault(300);
    await maintainRecoveryBases(chats);
    const input = request({ chatId: undefined }), saved = chats.createChat(input);
    setDefault(400);
    close();
    fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable creation database');
    recoverUserStateDatabase(directories); open();
    expect(chats.createChat(input)).toEqual(saved);
    expect(scale(saved.chatId)).toBe(300);
    expect(state.getComponent('global', 'current', 'global-config').value.npcRelationshipMaxDefault).toBe(400);
    expect(chats.database.prepare('SELECT count(*) AS n FROM chats').get().n).toBe(1);
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test.each(['checksum', 'value'])('invalid global %s aborts creation without partial rows', failure => {
    setDefault(300);
    const payload = JSON.stringify({ npcRelationshipMaxDefault: 1 });
    const hash = failure === 'checksum' ? 'wrong' : crypto.createHash('sha256').update(payload).digest('hex');
    state.database.prepare("UPDATE multihog_components SET payload = ?, checksum = ? WHERE scope_type = 'global' AND component_name = 'global-config'").run(payload, hash);
    expect(() => chats.createChat(request())).toThrow(expect.objectContaining({ code: failure === 'checksum' ? 'STATE_CHECKSUM_MISMATCH' : 'INVALID_RELATIONSHIP_DEFAULT' }));
    expect(chats.database.prepare('SELECT count(*) AS n FROM chats').get().n).toBe(0);
    expect(chats.database.prepare('SELECT count(*) AS n FROM chat_owners').get().n).toBe(0);
    expect(chats.database.prepare("SELECT count(*) AS n FROM multihog_components WHERE scope_type = 'campaign'").get().n).toBe(0);
});

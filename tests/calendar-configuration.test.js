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
import { DEFAULT_MODULES } from '../public/scripts/extensions/multihog/src/state/default-modules.js';
let root, dirs, app, chats, state, lore, chat;
function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(dirs, { importExisting: false }); state = new MultihogRepository(root); }
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function define(operation) { return state.commitLoreDefinition({ operation, expectedRevision: state.getComponent('global', 'current', 'global-config').revision, mutationId: crypto.randomUUID() }); }
function request(values, component = 'scheduler') { return { scope: component === 'global-config' ? 'global' : 'campaign', scopeId: component === 'global-config' ? 'current' : chat.chatId,
    component, mutationId: crypto.randomUUID(), expectedRevision: state.getComponent(component === 'global-config' ? 'global' : 'campaign', component === 'global-config' ? 'current' : chat.chatId, component).revision,
    operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) }; }
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-config-')); dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }; open();
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Clock', mutationId: 'create', messages: [] }); });
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test('calendar writes update only scheduler leaves and leave custom prompt/module bodies unchanged', () => {
    define({ type: 'stock-set', id: 'npc', field: 'instruction', value: 'Custom Day X NPC prose' });
    const before = state.getComponent('global', 'current', 'global-config');
    state.commitComponent(request({ use24hTime: true, initialTime: '00:00', useDdMmYyFormat: true, initialDate: '31/12/2040' }));
    expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
    expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toMatchObject({ use24hTime: true, initialTime: '00:00' });
});
test.each([{ use24hTime: 'yes' }, { initialDate: {} }, { initialTime: 'x'.repeat(257) }])('invalid calendar values roll back all scheduler changes: %j', values => {
    expect(() => state.commitComponent(request({ initialTime: '10:00', ...values }))).toThrow(expect.objectContaining({ code: 'INVALID_CALENDAR_CONFIGURATION' }));
    expect(state.getComponent('campaign', chat.chatId, 'scheduler').revision).toBe(0);
});
test('calendar rollback, acknowledgement loss, restart and corrupt-primary replay preserve exact owned state', async () => {
    await maintainRecoveryBases(chats); const input = request({ use24hTime: true, initialTime: '00:00' });
    state.testHooks = { beforeCommit() { throw new Error('calendar rollback'); } }; expect(() => state.commitComponent(input)).toThrow('calendar rollback');
    expect(state.getComponent('campaign', chat.chatId, 'scheduler').revision).toBe(0);
    state.testHooks = { afterCommit() { throw new Error('calendar lost acknowledgement'); } }; expect(() => state.commitComponent(input)).toThrow('calendar lost'); state.testHooks = {};
    const saved = state.commitComponent(input); close(); open(); expect(state.commitComponent(input)).toEqual(saved);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable calendar database'); recoverUserStateDatabase(dirs); open();
    expect(state.commitComponent(input)).toEqual(saved); expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});
test('section-only release resets preserve literal custom modules and Lore reset stores canonical factory definitions', () => {
    for (const [id, value] of [['npc', 'Custom NPC prose'], ['loc', 'Custom location prose']]) define({ type: 'stock-set', id, field: 'instruction', value });
    const modules = state.getComponent('global', 'current', 'global-config').value.routerModules;
    state.commitComponent(request({ npcCoreSections: [{ id: 'custom', name: 'Custom section' }] }, 'global-config'));
    const release = categories => { const view = state.inspectPromptRelease({ chatId: chat.chatId }); return { chatId: chat.chatId, expectedChatRevision: view.chatRevision,
        expectedRevisions: view.expectedRevisions, fingerprint: view.release.fingerprint, mutationId: crypto.randomUUID(), categories }; };
    state.commitPromptRelease(release(['sections']));
    expect(state.getComponent('global', 'current', 'global-config').value.routerModules).toEqual(modules);
    state.commitComponent(request({ npcRelationshipMax: 333 }, 'tracker'));
    state.commitPromptRelease(release(['lorebook']));
    const stored = state.getComponent('global', 'current', 'global-config').value.routerModules;
    expect(stored?.npc?.instruction ?? DEFAULT_MODULES.npc.instruction).toBe(DEFAULT_MODULES.npc.instruction);
});

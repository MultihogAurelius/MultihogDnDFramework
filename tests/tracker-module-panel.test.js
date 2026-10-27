import crypto from 'node:crypto';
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
import { BLOCK_ORDER, resolveTimePromptKey } from '../public/scripts/extensions/multihog/constants.js';
let root, dirs, app, chats, state, lore, chat;
function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(dirs, { importExisting: false }); state = new MultihogRepository(root); }
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function request(operation, overrides = {}) {
    const view = state.inspectTrackerModules({ chatId: chat.chatId });
    return { chatId: chat.chatId, expectedChatRevision: view.chatRevision, expectedGlobalRevision: view.revisions['global-config'],
        expectedCampaignRevision: view.revisions['campaign-config'], expectedSchedulerRevision: view.revisions.scheduler,
        mutationId: crypto.randomUUID(), operation, ...overrides };
}
function fields(component, values) { const global = component === 'global-config'; return state.commitComponent({ scope: global ? 'global' : 'campaign',
    scopeId: global ? 'current' : chat.chatId, component, expectedRevision: state.getComponent(global ? 'global' : 'campaign', global ? 'current' : chat.chatId, component).revision,
    mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) }); }
function createCustom(scope = 'chat') {
    const captured = request({ type: 'reset', tag: 'TIME' });
    const { expectedSchedulerRevision, operation, ...input } = captured;
    return state.commitCustomModules({ ...input, operations: [{ type: 'create', scope, enabled: true,
        field: { tag: 'COURAGE', label: 'Courage', icon: '🔥', prompt: 'PRIVATE_MODULE_PROMPT', template: 'PRIVATE_TEMPLATE' } }] }).created[0].id;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-module-panel-')); dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }; open();
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Modules', mutationId: 'create', messages: [] }); });
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test('inspection is metadata-only, read-only and respects independent campaign membership', () => {
    const id = createCustom(), before = state.database.prepare('SELECT * FROM multihog_components ORDER BY scope_type,scope_id,component_name').all();
    const view = state.inspectTrackerModules({ chatId: chat.chatId });
    expect(view.settings.customFields).toContainEqual(expect.objectContaining({ id, tag: 'COURAGE', enabled: true }));
    expect(JSON.stringify(view)).not.toContain('PRIVATE_'); expect(view.settings).not.toHaveProperty('stockPrompts');
    expect(state.database.prepare('SELECT * FROM multihog_components ORDER BY scope_type,scope_id,component_name').all()).toEqual(before);
    const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
    expect(state.inspectTrackerModules({ chatId: other.chatId }).settings.customFields).toContainEqual(expect.objectContaining({ id, enabled: false, _chatSetupMember: false }));
});
test('party and bench coupling is atomic and returning to factory values stays sparse', () => {
    state.commitTrackerModuleIntent(request({ type: 'enabled', tag: 'PARTY', enabled: false }));
    let value = state.getComponent('campaign', chat.chatId, 'campaign-config').value;
    expect(value).toMatchObject({ modules: { party: false, 'benched party': false }, syspromptModules: { party_bench: false } });
    state.commitTrackerModuleIntent(request({ type: 'enabled', tag: 'BENCHED PARTY', enabled: true }));
    value = state.getComponent('campaign', chat.chatId, 'campaign-config').value;
    expect(value.modules).not.toHaveProperty('party'); expect(value.modules).not.toHaveProperty('benched party'); expect(value.syspromptModules).not.toHaveProperty('party_bench');
    expect(state.inspectTrackerModules({ chatId: chat.chatId }).settings.modules.party).toBe(true);
});
test('movement uses immutable custom IDs and stays in its activation pool', () => {
    const id = createCustom();
    state.commitTrackerModuleIntent(request({ type: 'enabled', tag: 'XP', enabled: false }));
    state.commitTrackerModuleIntent(request({ type: 'move', target: { kind: 'custom', id }, direction: 'up' }));
    const view = state.inspectTrackerModules({ chatId: chat.chatId }).settings;
    expect(view.fullOrder.indexOf('COURAGE')).toBeLessThan(view.fullOrder.indexOf('QUESTS'));
    expect(view.fullOrder.indexOf('XP')).toBe(BLOCK_ORDER.indexOf('XP'));
    expect(view.customFields.find(row => row.id === id).tag).toBe('COURAGE');
});
test('display-group movement retains hidden quest positions and global group definitions', () => {
    fields('global-config', { displayGroups: [{ id: 'group-id', name: 'Vitals', members: ['XP', 'TIME'], enabled: true }], displayGroupsEnabled: true });
    fields('campaign-config', { syspromptModules: { quests: false }, blockOrder: ['COMBAT', 'QUESTS', 'CHARACTER', 'PARTY', 'INVENTORY', 'ABILITIES', 'SPELLS', 'XP', 'TIME'] });
    const before = state.getComponent('global', 'current', 'global-config');
    state.commitTrackerModuleIntent(request({ type: 'move-group', groupId: 'group-id', direction: 'up' }));
    const view = state.inspectTrackerModules({ chatId: chat.chatId }); expect(view.settings.fullOrder[1]).toBe('QUESTS');
    expect(view.settings.blockOrder.indexOf('XP')).toBeLessThan(view.settings.blockOrder.indexOf('SPELLS'));
    expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
});
test('time reset resolves the captured scheduler policy and deletes only that override', () => {
    fields('scheduler', { use24hTime: true, useDdMmYyFormat: true });
    const key = resolveTimePromptKey({ use24hTime: true, useDdMmYyFormat: true });
    fields('campaign-config', { stockPrompts: { [key]: 'Custom calendar prompt', inventory: 'Keep this prompt' } });
    state.commitTrackerModuleIntent(request({ type: 'reset', tag: 'TIME' }));
    expect(state.getComponent('campaign', chat.chatId, 'campaign-config').value.stockPrompts).toEqual({ inventory: 'Keep this prompt' });
});
test.each(['expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'expectedSchedulerRevision'])('stale %s rejects the complete module action', key => {
    const input = request({ type: 'enabled', tag: 'PARTY', enabled: false }); input[key]++;
    expect(() => state.commitTrackerModuleIntent(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(state.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
});
test('invalid targets, extra snapshots and boundary no-ops cannot mutate components', () => {
    const noop = state.commitTrackerModuleIntent(request({ type: 'move', target: { kind: 'stock', tag: 'COMBAT' }, direction: 'up' }));
    expect(noop.revisions['campaign-config']).toBe(0);
    for (const operation of [{ type: 'enabled', tag: 'PARTY', enabled: false, modules: {} }, { type: 'move', target: { kind: 'custom', id: crypto.randomUUID() }, direction: 'up' },
        { type: 'move-group', groupId: 'missing', direction: 'down' }]) expect(() => state.commitTrackerModuleIntent(request(operation))).toThrow();
    expect(state.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
});
test('rollback, lost acknowledgement, restart and corrupt-primary replay preserve one atomic action', async () => {
    await maintainRecoveryBases(chats); const input = request({ type: 'enabled', tag: 'PARTY', enabled: false });
    state.testHooks = { beforeCommit() { throw new Error('module intent rollback'); } }; expect(() => state.commitTrackerModuleIntent(input)).toThrow('module intent rollback');
    expect(state.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
    state.testHooks = { afterCommit() { throw new Error('module intent lost acknowledgement'); } }; expect(() => state.commitTrackerModuleIntent(input)).toThrow('module intent lost'); state.testHooks = {};
    const saved = state.commitTrackerModuleIntent(input); close(); open(); expect(state.commitTrackerModuleIntent(input)).toEqual(saved);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable module intents'); recoverUserStateDatabase(dirs); open();
    expect(state.commitTrackerModuleIntent(input)).toEqual(saved); expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

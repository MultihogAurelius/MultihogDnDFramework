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
let root, dirs, app, chats, state, lore, chat;
function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(dirs, { importExisting: false }); state = new MultihogRepository(root); }
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function request(component, values) { const global = component === 'global-config'; return { scope: global ? 'global' : 'campaign', scopeId: global ? 'current' : chat.chatId,
    component, expectedRevision: state.getComponent(global ? 'global' : 'campaign', global ? 'current' : chat.chatId, component).revision, mutationId: crypto.randomUUID(),
    operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) }; }
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'module-editor-')); dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }; open();
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Modules', mutationId: 'create', messages: [] }); });
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test.each([['global-config', { categoryRenderOptions: { TIME: { fontSize: 'large' } } }], ['campaign-config', { modulePageSizes: { INVENTORY: 0 } }],
    ['campaign-config', { stockPrompts: { inventory: {} } }]])('invalid %s editor values reject without partial writes', (component, values) => {
    expect(() => state.commitComponent(request(component, values))).toThrow(expect.objectContaining({ code: 'INVALID_MODULE_EDITOR_CONFIGURATION' }));
    expect(state.getComponent(component === 'global-config' ? 'global' : 'campaign', component === 'global-config' ? 'current' : chat.chatId, component).revision).toBe(0);
});
test('stock prompt and pagination commit atomically, retry idempotently, and reject stale writes', () => {
    const input = request('campaign-config', { stockPrompts: { inventory: 'Custom instructions' }, modulePageSizes: { INVENTORY: 9 } });
    state.testHooks = { beforeCommit() { throw new Error('module rollback'); } }; expect(() => state.commitComponent(input)).toThrow('module rollback'); state.testHooks = {};
    expect(state.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
    const result = state.commitComponent(input); expect(state.commitComponent(input)).toEqual({ ...result, idempotent: true });
    expect(() => state.commitComponent({ ...input, mutationId: 'stale-editor' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
test('appearance and stock documents survive lost acknowledgement, restart and corruption recovery', async () => {
    await maintainRecoveryBases(chats);
    const appearance = request('global-config', { categoryRenderOptions: { TIME: { bold: true, customMetadata: 'kept' } } });
    const stock = request('campaign-config', { stockPrompts: { inventory: 'Custom instructions' }, modulePageSizes: { INVENTORY: 9 } });
    for (const input of [appearance, stock]) { state.testHooks = { afterCommit() { throw new Error('lost editor acknowledgement'); } }; expect(() => state.commitComponent(input)).toThrow('lost editor'); state.testHooks = {}; state.commitComponent(input); }
    close(); open(); const saved = [appearance, stock].map(input => state.commitComponent(input));
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable module editor database'); recoverUserStateDatabase(dirs); open();
    expect([appearance, stock].map(input => state.commitComponent(input))).toEqual(saved);
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

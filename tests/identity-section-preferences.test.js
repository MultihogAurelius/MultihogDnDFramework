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
import { DEFAULT_NPC_SECTIONS } from '../public/scripts/extensions/multihog/src/state/schema-sections.js';
let root, dirs, app, chats, state, lore;
function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(dirs, { importExisting: false }); state = new MultihogRepository(root); }
function close() { state.close(); chats.close(); lore.close(); app.close(); }
function input(values, mutationId = crypto.randomUUID()) {
    return { scope: 'global', scopeId: 'current', component: 'global-config', mutationId,
        expectedRevision: state.getComponent('global', 'current', 'global-config').revision,
        operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) };
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-sections-'));
    dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open();
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test.each([[], [{ ...DEFAULT_NPC_SECTIONS[0], color: 'red' }], [DEFAULT_NPC_SECTIONS[0], DEFAULT_NPC_SECTIONS[0]]].map(sections => [sections]))('invalid sections reject atomically: %j', sections => {
    expect(() => state.commitComponent(input({ npcMajorWords: 333, npcCoreSections: sections }))).toThrow(expect.objectContaining({ code: 'INVALID_IDENTITY_SECTIONS' }));
    expect(state.getComponent('global', 'current', 'global-config').revision).toBe(0);
});
test('named presets and sections commit together without changing custom instructions or campaign state', () => {
    for (const [id, value] of [['npc', 'Custom NPC prompt'], ['loc', 'Custom location prompt']]) state.commitLoreDefinition({
        operation: { type: 'stock-set', id, field: 'instruction', value }, expectedRevision: state.getComponent('global', 'current', 'global-config').revision, mutationId: crypto.randomUUID() });
    const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Scene', mutationId: 'chat', messages: [] });
    const before = state.bootstrap(chat.chatId).campaign;
    const sections = [{ ...DEFAULT_NPC_SECTIONS[0], name: 'Lineage' }];
    const request = input({ npcCoreSections: sections, npcSectionPresets: { Setting: sections }, _activePreset_npcSectionPresets: 'Setting' });
    state.testHooks = { beforeCommit() { throw new Error('rollback sections'); } };
    expect(() => state.commitComponent(request)).toThrow('rollback sections'); state.testHooks = {};
    state.commitComponent(request);
    expect(state.getComponent('global', 'current', 'global-config').value).toMatchObject({ npcCoreSections: sections,
        npcSectionPresets: { Setting: sections }, routerModules: { npc: { instruction: 'Custom NPC prompt' }, loc: { instruction: 'Custom location prompt' } } });
    expect(state.bootstrap(chat.chatId).campaign).toEqual(before);
    expect(() => state.commitComponent({ ...request, mutationId: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
test('sparse named sections remain valid without manufacturing display metadata', () => {
    const sections = [{ id: 'oath', name: 'Oath' }];
    state.commitComponent(input({ npcCoreSections: sections }));
    expect(state.getComponent('global', 'current', 'global-config').value.npcCoreSections).toEqual(sections);
});
test('acknowledgement loss, restart and corrupt-primary replay retain the exact section/preset mutation', async () => {
    await maintainRecoveryBases(chats);
    const sections = [{ ...DEFAULT_NPC_SECTIONS[0], name: 'Ancestry' }];
    const request = input({ npcCoreSections: sections, npcSectionPresets: { Test: sections } });
    state.testHooks = { afterCommit() { throw new Error('lost section acknowledgement'); } };
    expect(() => state.commitComponent(request)).toThrow('lost section acknowledgement'); state.testHooks = {};
    const saved = state.commitComponent(request); close(); open();
    expect(state.commitComponent(request)).toEqual(saved);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable sections database'); recoverUserStateDatabase(dirs); open();
    expect(state.commitComponent(request)).toEqual(saved);
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

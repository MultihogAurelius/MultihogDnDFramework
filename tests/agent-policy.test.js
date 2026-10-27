import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { RNG_DEFAULTS, rngConfigurationChange } from '../public/scripts/multihog/rng-configuration-contract.js';
let root, directories, app, chats, state, chat;
function open() { app = new AppStateRepository(root); chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(root); }
function close() { state?.close(); chats?.close(); app?.close(); }
function input(component, values, mutationId = crypto.randomUUID()) {
    const scope = component === 'global-config' ? 'global' : 'campaign', scopeId = scope === 'global' ? 'current' : chat.chatId;
    return { scope, scopeId, component, expectedRevision: state.getComponent(scope, scopeId, component).revision, mutationId,
        operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) };
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-policy-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Policy', mutationId: 'create', messages: [] });
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
test('coupled RNG writes are atomic, reject nonboolean leaves and recover acknowledged flags', async () => {
    const values = rngConfigurationChange({ ...RNG_DEFAULTS, diceD100Mode: true }, { type: 'mode', value: 'hybrid' });
    const request = input('campaign-config', values), before = state.bootstrap(chat.chatId);
    expect(() => state.commitComponent({ ...request, operations: [...request.operations, { type: 'set', path: 'rngQueueD100', value: 'true' }] }))
        .toThrow(expect.objectContaining({ code: 'INVALID_RNG_CONFIGURATION' }));
    expect(state.bootstrap(chat.chatId)).toEqual(before);
    state.testHooks = { beforeCommit() { throw new Error('RNG rollback'); } };
    expect(() => state.commitComponent(request)).toThrow('RNG rollback'); expect(state.bootstrap(chat.chatId)).toEqual(before); state.testHooks = {};
    await maintainRecoveryBases(chats); const saved = state.commitComponent(request);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable RNG database'); recoverUserStateDatabase(directories); open();
    expect(state.commitComponent(request)).toMatchObject({ revision: saved.revision, value: values, idempotent: true });
});
test.each(['worldProgressionInjection', 'loreInjection', 'routerDefault'])('%s position and role remain a valid atomic pair', prefix => {
    state.commitComponent(input('campaign-config', { [prefix + 'Position']: 4, [prefix + 'Role']: 2 }));
    const before = state.bootstrap(chat.chatId);
    expect(() => state.commitComponent(input('campaign-config', { [prefix + 'Position']: 0 })))
        .toThrow(expect.objectContaining({ code: 'INVALID_AGENT_POLICY' }));
    expect(state.bootstrap(chat.chatId)).toEqual(before);
    const result = state.commitComponent(input('campaign-config', { [prefix + 'Position']: 0, [prefix + 'Role']: 0 }));
    expect(result.value).toMatchObject({ [prefix + 'Position']: 0, [prefix + 'Role']: 0 });
});
test('non-depth entry positions are valid while invalid roles and null policy values roll back', () => {
    state.commitComponent(input('campaign-config', { routerDefaultPosition: 7, routerDefaultRole: 0 }));
    const before = state.bootstrap(chat.chatId);
    for (const values of [{ loreInjectionPosition: 8 }, { loreInjectionRole: null }, { worldProgressionInjectionRole: '1' }])
        expect(() => state.commitComponent(input('campaign-config', values))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_POLICY' }));
    expect(state.bootstrap(chat.chatId)).toEqual(before);
});
test('lookback policy and an unrelated scalar commit together or not at all', () => {
    const before = state.bootstrap(chat.chatId);
    expect(() => state.commitComponent(input('global-config', { routerLookbackSinceLastRun: true, routerLookbackSinceLastUser: true, routerMaxKeywordOverflow: 0 })))
        .toThrow(expect.objectContaining({ code: 'INVALID_AGENT_POLICY' })); expect(state.bootstrap(chat.chatId)).toEqual(before);
    const result = state.commitComponent(input('global-config', { routerLookbackSinceLastRun: false, routerLookbackSinceLastUser: true, routerMaxKeywordOverflow: 0 }));
    expect(result.value).toMatchObject({ routerLookbackSinceLastRun: false, routerLookbackSinceLastUser: true, routerMaxKeywordOverflow: 0 });
});
test('stale revisions fail closed and exact retries preserve the original revision', () => {
    const request = input('global-config', { routerPaused: true }), result = state.commitComponent(request);
    expect(state.commitComponent(request)).toMatchObject({ revision: result.revision, idempotent: true });
    expect(() => state.commitComponent({ ...request, mutationId: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
test('faults before commit roll back both policy leaves and receipt; same request retries once', () => {
    const request = input('global-config', { routerLookbackSinceLastRun: false, routerLookbackSinceLastUser: false });
    const before = state.bootstrap(chat.chatId); state.testHooks = { beforeCommit() { throw new Error('policy rollback'); } };
    expect(() => state.commitComponent(request)).toThrow('policy rollback'); expect(state.bootstrap(chat.chatId)).toEqual(before);
    state.testHooks = {}; const result = state.commitComponent(request); expect(state.commitComponent(request).revision).toBe(result.revision);
});
test('verified-base recovery preserves acknowledged placement, lookback and exact receipt', async () => {
    await maintainRecoveryBases(chats);
    const a = input('campaign-config', { loreInjectionPosition: 4, loreInjectionRole: 1, loreInjectionDepth: 0 }); const saved = state.commitComponent(a);
    const b = input('global-config', { routerLookbackSinceLastRun: false, routerLookbackSinceLastUser: true }); state.commitComponent(b);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable policy database'); recoverUserStateDatabase(directories); open();
    expect(state.commitComponent(a)).toMatchObject({ revision: saved.revision, value: saved.value, idempotent: true });
    expect(state.commitComponent(b).value).toMatchObject({ routerLookbackSinceLastUser: true });
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

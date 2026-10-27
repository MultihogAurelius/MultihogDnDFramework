import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { buildDefaultSettings } from '../public/scripts/extensions/multihog/src/state/defaults.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

let root, directories, app, chats, state, chat, other;
function open() { app = new AppStateRepository(root); chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(root); }
function close() { state?.close(); chats?.close(); app?.close(); }
function intent(enabled = false, chatId = chat.chatId) {
    return { chatId, enabled, mutationId: crypto.randomUUID(), expectedRevision: state.getComponent('global', 'current', 'global-config').revision };
}
function seed(kind, { chatId = chat.chatId, mode = 'manual', status = 'streaming', jobStatus = 'running', selected = null } = {}) {
    const id = crypto.randomUUID(), jobId = crypto.randomUUID(), now = Date.now();
    state.database.prepare(`INSERT INTO multihog_generation_runs(id,chat_id,status,profile_snapshot_json,prompt_snapshot_json,
        input_revisions_json,mutation_id,created_at,updated_at,selected_variant_id) VALUES (?, ?, ?, '{}', ?, '{}', ?, ?, ?, ?)`)
        .run(id, chatId, status, JSON.stringify({ mode }), id, now, now, selected);
    state.database.prepare(`INSERT INTO multihog_generation_jobs(id,run_id,chat_id,kind,status,lease_token,lease_expires_at,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, 'fixture-lease', ?, ?, ?)`).run(jobId, id, chatId, kind, jobStatus, now + 30000, now, now);
    return { id, jobId };
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-power-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open();
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Power', mutationId: 'create', messages: [] });
    other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other', messages: [] });
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

test('power-off cancels only its captured chat and the three existing foreground manual kinds', () => {
    const stopped = ['lorebook-agent', 'map-updater', 'map-evolution'].map(kind => seed(kind));
    const retained = [seed('lorebook-agent', { chatId: other.chatId }), seed('lorebook-agent', { mode: 'append', selected: crypto.randomUUID() }),
        ...['state-tracker', 'world-progression', 'map-architect'].map(kind => seed(kind))];
    const result = state.commitRuntimePower(intent());
    expect(result.cancelledRunIds.sort()).toEqual(stopped.map(run => run.id).sort());
    for (const run of stopped) {
        expect(state.getGenerationRun(run.id).status).toBe('aborted');
        expect(state.database.prepare('SELECT status,lease_token,lease_expires_at FROM multihog_generation_jobs WHERE id=?').get(run.jobId))
            .toEqual({ status: 'cancelled', lease_token: null, lease_expires_at: null });
        expect(() => state.renewJobLease({ jobId: run.jobId, leaseToken: 'fixture-lease' })).toThrow();
    }
    for (const run of retained) expect(state.getGenerationRun(run.id).status).toBe('streaming');
    expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
test('empty global target, enable and already-disabled actions do not cancel explicit manual work', () => {
    expect(buildDefaultSettings().enabled).toBe(true);
    const run = seed('lorebook-agent');
    expect(state.commitRuntimePower(intent(false, '')).cancelledRunIds).toEqual([]);
    expect(state.commitRuntimePower(intent()).cancelledRunIds).toEqual([]);
    const enabled = state.commitRuntimePower(intent(true));
    expect(enabled.value).not.toHaveProperty('enabled'); // factory-on is sparse
    expect(state.getGenerationRun(run.id).status).toBe('streaming');
});
test('power leaves prompts, manual Main mode, paused state and the Lore preference untouched', () => {
    const values = { routerEnabled: true, paused: true, customSysprompt: true, routerSystemPromptTemplate: 'CUSTOM', debugMode: true };
    state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0, mutationId: 'preferences',
        operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
    const result = state.commitRuntimePower(intent());
    expect(result.value).toEqual({ ...values, enabled: false });
    expect(state.commitRuntimePower(intent(true)).value).toEqual(values);
});
test('stale revision, bad target and invalid requests change neither power nor jobs', () => {
    const run = seed('map-updater'), stale = intent(); state.commitRuntimePower(intent(true));
    expect(() => state.commitRuntimePower(stale)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(() => state.commitRuntimePower(intent(false, crypto.randomUUID()))).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
    for (const patch of [{ chatId: '../bad' }, { enabled: 'false' }, { operations: [] }, { mutationId: '' }, { expectedRevision: -1 }]) {
        expect(() => state.commitRuntimePower({ ...intent(), ...patch })).toThrow();
    }
    expect(state.getGenerationRun(run.id).status).toBe('streaming');
});
test('fault before commit rolls back power, cancellations, events and receipts together', () => {
    const run = seed('map-evolution'), request = intent(), before = state.bootstrap(chat.chatId);
    state.testHooks = { beforeCommit() { throw new Error('power rollback'); } };
    expect(() => state.commitRuntimePower(request)).toThrow('power rollback');
    expect(state.bootstrap(chat.chatId)).toEqual(before);
    expect(state.getGenerationRun(run.id).status).toBe('streaming');
    state.testHooks = {}; expect(state.commitRuntimePower(request).cancelledRunIds).toEqual([run.id]);
});
test('lost acknowledgement retries the exact receipt after restart and never cancels a newer run', () => {
    const run = seed('lorebook-agent'), request = intent();
    state.testHooks = { afterCommit() { throw new Error('lost power ack'); } };
    expect(() => state.commitRuntimePower(request)).toThrow('lost power ack');
    close(); open(); const later = seed('map-updater');
    const result = state.commitRuntimePower(request);
    expect(result.cancelledRunIds).toEqual([run.id]);
    expect(state.getGenerationRun(later.id).status).toBe('streaming');
    expect(() => state.commitRuntimePower({ ...request, chatId: other.chatId })).toThrow();
});
test('verified-base corruption replay recovers acknowledged power, revoked leases and receipt', async () => {
    const run = seed('map-evolution'), request = intent(); await maintainRecoveryBases(chats);
    const saved = state.commitRuntimePower(request); close();
    fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable power database');
    recoverUserStateDatabase(directories); open();
    expect(state.commitRuntimePower(request)).toEqual(saved);
    expect(state.getGenerationRun(run.id).status).toBe('aborted');
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

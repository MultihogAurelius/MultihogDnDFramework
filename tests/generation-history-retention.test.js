import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

function directories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-history-retention-'));
    const result = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const directory of Object.values(result).slice(1)) fs.mkdirSync(directory, { recursive: true });
    return result;
}

describe('bounded terminal generation history', () => {
    let paths;
    let app;
    let chats;
    let multihog;
    let chat;

    beforeEach(() => {
        paths = directories();
        app = new AppStateRepository(paths.root);
        chats = new ChatStateRepository(paths, { reconcileProjections: false });
        multihog = new MultihogRepository(paths.root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'test', name: 'Campaign',
            messages: [{ name: 'Narrator', mes: 'A reply.' }], mutationId: 'create-chat' });
    });

    afterEach(() => {
        multihog?.close();
        chats?.close();
        app?.close();
        fs.rmSync(paths.root, { recursive: true, force: true });
    });

    function insertRun(id, { status = 'finalized', updatedAt = Date.now(), payload = 'x'.repeat(4096) } = {}) {
        chats.database.prepare(`INSERT INTO multihog_generation_runs(
            id, chat_id, status, profile_snapshot_json, prompt_snapshot_json,
            input_revisions_json, mutation_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?)`).run(id, chat.chatId, status,
            JSON.stringify({ model: 'test/model', payload }), JSON.stringify({ prompt: payload }),
            `run:${id}`, updatedAt, updatedAt);
        if (status === 'finalized') {
            chats.database.prepare(`INSERT INTO multihog_generation_jobs(
                id, run_id, chat_id, kind, required, status, output_json,
                attempt_count, created_at, updated_at
            ) VALUES (?, ?, ?, 'narrator', 1, 'succeeded', ?, 1, ?, ?)`).run(
                `job:${id}`, id, chat.chatId, JSON.stringify({ response: payload }), updatedAt, updatedAt);
        }
    }

    test('keeps recent run identities while compacting old prompt and job payloads', () => {
        const now = Date.now();
        for (let index = 0; index < 131; index++) {
            insertRun(`run-${index}`, { updatedAt: now - 100_000 + index });
        }
        insertRun('run-active', { status: 'queued', updatedAt: now });
        const before = multihog.getStatus();
        expect(multihog.abortGeneration('run-active').run.status).toBe('aborted');
        const after = multihog.getStatus();
        expect(after.generationRunBytes).toBeLessThan(before.generationRunBytes);
        expect(after.generationJobBytes).toBeLessThan(before.generationJobBytes);
        const oldest = multihog.getGenerationRun('run-0');
        expect(oldest.profile).toEqual({});
        expect(oldest.promptSnapshot).toEqual({});
        expect(oldest.jobs[0].output).toBeNull();
        const newest = multihog.getGenerationRun('run-130');
        expect(newest.profile.payload).toHaveLength(4096);
        expect(newest.jobs[0].output.response).toHaveLength(4096);
        expect(multihog.getGenerationRun('run-active').status).toBe('aborted');
        expect(chats.database.prepare(`SELECT count(*) AS count FROM multihog_generation_runs
            WHERE prompt_snapshot_json = '{}' AND id LIKE 'run-%'`).get().count).toBe(4);
    });

    test('compacts large terminal snapshots before the run-count threshold', () => {
        const now = Date.now();
        const payload = '世'.repeat(1024 * 1024);
        for (let index = 0; index < 4; index++) {
            insertRun(`large-${index}`, { updatedAt: now - 100 + index, payload });
        }
        insertRun('run-active', { status: 'queued', updatedAt: now, payload: '' });
        multihog.abortGeneration('run-active');
        expect(multihog.getGenerationRun('large-0').promptSnapshot).toEqual({});
        expect(multihog.getGenerationRun('large-3').promptSnapshot.prompt).toHaveLength(payload.length);
        const retained = chats.database.prepare(`SELECT sum(length(CAST(prompt_snapshot_json AS BLOB))
            + length(CAST(profile_snapshot_json AS BLOB))) AS bytes FROM multihog_generation_runs`).get();
        expect(retained.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    });

    test('counts retained job results and tool transcripts toward the same byte budget', () => {
        const now = Date.now();
        const largeResult = JSON.stringify('世'.repeat(1024 * 1024));
        for (let index = 0; index < 3; index++) {
            const id = `tools-${index}`;
            insertRun(id, { updatedAt: now - 100 + index, payload: '' });
            chats.database.prepare('UPDATE multihog_generation_jobs SET output_json=? WHERE run_id=?').run(largeResult, id);
            chats.database.prepare(`INSERT INTO multihog_narrator_tools(
                run_id, call_id, ordinal, call_json, call_checksum, result_json, result_checksum, committed_at
            ) VALUES (?, 'tool', 0, '{}', 'checksum', ?, 'checksum', ?)`).run(id, largeResult, now);
        }
        insertRun('run-active', { status: 'queued', updatedAt: now, payload: '' });
        multihog.abortGeneration('run-active');
        expect(multihog.getGenerationRun('tools-0').jobs[0].output).toBeNull();
        expect(multihog.getGenerationRun('tools-2').jobs[0].output).not.toBeNull();
        expect(chats.database.prepare('SELECT run_id FROM multihog_narrator_tools ORDER BY run_id').all().map(row => row.run_id))
            .toEqual(['tools-1', 'tools-2']);
    });

    test('replays removal of an expired run and its variant provenance after corruption', async () => {
        const oldRunId = 'expired-run';
        insertRun(oldRunId, { updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 });
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const variantId = chats.listMessageVariants({ chatId: chat.chatId, messageId }).selectedVariantId;
        chats.database.prepare(`UPDATE multihog_message_variants SET source_run_id = ? WHERE id = ?`)
            .run(oldRunId, variantId);
        insertRun('run-active', { status: 'queued' });
        await maintainRecoveryBases(chats);
        multihog.abortGeneration('run-active');
        expect(chats.database.prepare(`SELECT id FROM multihog_generation_runs WHERE id = ?`)
            .get(oldRunId)).toBeUndefined();
        expect(chats.database.prepare(`SELECT source_run_id FROM multihog_message_variants WHERE id = ?`)
            .get(variantId).source_run_id).toBeNull();
        multihog.close(); multihog = null;
        chats.close(); chats = null;
        app.close(); app = null;
        fs.writeFileSync(path.join(paths.root, 'user-state.sqlite3'), 'corrupt disposable test database');
        recoverUserStateDatabase(paths);
        chats = new ChatStateRepository(paths, { reconcileProjections: false });
        expect(chats.database.prepare(`SELECT id FROM multihog_generation_runs WHERE id = ?`)
            .get(oldRunId)).toBeUndefined();
        expect(chats.database.prepare(`SELECT source_run_id FROM multihog_message_variants WHERE id = ?`)
            .get(variantId).source_run_id).toBeNull();
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('A reply.');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('retains unresolved barriers and runs still covered by mutation receipts', () => {
        const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
        insertRun('protected-chat-receipt', { updatedAt: old });
        insertRun('protected-generation-receipt', { updatedAt: old });
        insertRun('unresolved-barrier', { status: 'barrier_failed', updatedAt: old });
        chats.database.prepare(`INSERT INTO chat_mutation_receipts(
            mutation_id, chat_id, request_checksum, response_json, commit_sequence, committed_at
        ) VALUES (?, ?, 'checksum', '{}', 0, ?)`).run('run:protected-chat-receipt', chat.chatId, old);
        chats.database.prepare(`INSERT INTO multihog_generation_receipts(
            mutation_id, request_checksum, response_json, commit_sequence, committed_at
        ) VALUES ('protected-job', 'checksum', ?, 0, ?)`).run(
            JSON.stringify({ runId: 'protected-generation-receipt' }), old);
        insertRun('run-active', { status: 'queued' });
        multihog.abortGeneration('run-active');
        for (const id of ['protected-chat-receipt', 'protected-generation-receipt', 'unresolved-barrier']) {
            expect(chats.database.prepare('SELECT id FROM multihog_generation_runs WHERE id = ?').get(id))
                .toBeDefined();
        }
    });

    test('rolls history maintenance back with a failed terminal transition', () => {
        const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
        insertRun('expired-run', { updatedAt: old });
        insertRun('run-active', { status: 'queued' });
        multihog.testHooks.beforeCommit = () => { throw new Error('injected maintenance failure'); };
        expect(() => multihog.abortGeneration('run-active')).toThrow('injected maintenance failure');
        delete multihog.testHooks.beforeCommit;
        expect(multihog.getGenerationRun('run-active').status).toBe('queued');
        expect(multihog.getGenerationRun('expired-run').promptSnapshot.prompt).toHaveLength(4096);
        multihog.abortGeneration('run-active');
        expect(chats.database.prepare('SELECT id FROM multihog_generation_runs WHERE id = ?')
            .get('expired-run')).toBeUndefined();
    });
});

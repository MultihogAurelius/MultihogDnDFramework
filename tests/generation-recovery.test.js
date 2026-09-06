import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogMutationReuseError } from '../src/multihog/errors.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('durable generation bookkeeping', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories);
        multihog = new MultihogRepository(directories.root);
    }

    function close() {
        multihog?.close(); multihog = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-recovery-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign',
            messages: [], mutationId: 'create-chat' });
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function queue() {
        return chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'queue-turn', userMessage: { is_user: true, mes: 'Proceed.' } });
    }

    test.each(['beforeRedo', 'afterRedo', 'beforeCommit', 'afterCommit'])(
        'retries a job completion exactly once after a fault at %s', boundary => {
            const queued = queue();
            const job = multihog.claimNextJob();
            const request = { jobId: job.id, leaseToken: job.leaseToken, output: { ready: true } };
            multihog.testHooks[boundary] = () => { throw new Error(`injected:${boundary}`); };
            expect(() => multihog.completeJob(request)).toThrow(`injected:${boundary}`);
            expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status)
                .toBe(boundary === 'afterCommit' ? 'succeeded' : 'running');
            multihog.testHooks = {};
            expect(multihog.completeJob(request).jobs.find(item => item.id === job.id).status).toBe('succeeded');
            expect(multihog.completeJob(request).jobs.find(item => item.id === job.id).status).toBe('succeeded');
            const mutationId = `job-complete:${job.id}:${job.leaseToken}`;
            const receipt = multihog.database.prepare(`SELECT * FROM multihog_generation_receipts
                WHERE mutation_id = ?`).get(mutationId);
            expect(chats.redo.hasCommit(receipt.commit_sequence, mutationId)).toBe(true);
            expect(() => multihog.completeJob({ ...request, output: { ready: false } }))
                .toThrow(MultihogMutationReuseError);
        },
    );

    test('expires four worker leases into an explicit barrier failure without a fifth attempt', () => {
        const queued = queue();
        for (let attempt = 1; attempt <= 4; attempt++) {
            const job = multihog.claimNextJob();
            expect(job.attempts).toBe(attempt);
            multihog.database.prepare('UPDATE multihog_generation_jobs SET lease_expires_at = 0 WHERE id = ?').run(job.id);
            expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken }))
                .toThrow(expect.objectContaining({ code: 'GENERATION_JOB_LEASE_CONFLICT' }));
            expect(multihog.claimNextJob()).toBeNull();
            multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        }
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.status).toBe('barrier_failed');
        expect(run.jobs.find(job => job.kind === 'pre-prompt-context')).toMatchObject({
            status: 'failed', attempts: 4, error: { code: 'GENERATION_JOB_LEASE_EXPIRED' },
        });
        expect(multihog.claimNextJob()).toBeNull();
    });

    test.each(['next-write', 'restart'])('finishes a committed job recovery marker on %s without a client retry', mode => {
        queue();
        const job = multihog.claimNextJob();
        multihog.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken })).toThrow('lost acknowledgement');
        const mutationId = `job-complete:${job.id}:${job.leaseToken}`;
        const receipt = multihog.database.prepare(`SELECT commit_sequence FROM multihog_generation_receipts
            WHERE mutation_id = ?`).get(mutationId);
        expect(chats.redo.hasCommit(receipt.commit_sequence, mutationId)).toBe(false);
        if (mode === 'restart') {
            close();
            open();
        } else {
            multihog.testHooks = {};
            const nextJob = multihog.claimNextJob({ kinds: ['prompt-snapshot'] });
            expect(nextJob.kind).toBe('prompt-snapshot');
        }
        expect(chats.redo.hasCommit(receipt.commit_sequence, mutationId)).toBe(true);
    });

    test('idle and dependency-blocked coordinator polls do not grow receipts or the recovery chain', () => {
        const coordinator = new GenerationCoordinator(multihog);
        for (const withPendingTurn of [false, true]) {
            if (withPendingTurn) queue();
            if (withPendingTurn) expect(coordinator.runOnce()).toBe(2);
            const before = multihog.database.prepare('SELECT max(sequence) AS sequence FROM user_commit_ledger').get();
            const status = multihog.getStatus();
            for (let count = 0; count < 50; count++) expect(coordinator.runOnce()).toBe(0);
            expect(multihog.database.prepare('SELECT max(sequence) AS sequence FROM user_commit_ledger').get()).toEqual(before);
            expect(multihog.getStatus().generationReceiptRows).toBe(status.generationReceiptRows);
        }
    });

    test('resumes failed post-turn work without leaving the completed turn queued forever', () => {
        const queued = queue();
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob();
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize', payload: { mes: 'The gate opens.' } });
        expect(() => multihog.abortGeneration(queued.runId))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_ABORT_REJECTED' }));
        for (let attempt = 0; attempt < 4; attempt++) {
            const job = multihog.claimNextJob();
            multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED' } });
            multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        }
        expect(multihog.getGenerationRun(queued.runId).status).toBe('barrier_failed');
        expect(multihog.retryGeneration(queued.runId).run.status).toBe('streaming');
        let job;
        while ((job = multihog.claimNextJob())) multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
    });

    test('a stale-state waiver cannot skip prompt validation and successful waivers are idempotent', () => {
        const queued = queue();
        for (let attempt = 0; attempt < 4; attempt++) {
            const job = multihog.claimNextJob();
            multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED' } });
            multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        }
        const waiver = { runId: queued.runId, jobIds: [queued.prePromptJobId],
            inputRevisions: queued.inputRevisions, mutationId: 'waive-context' };
        const first = multihog.waiveFailedJobs(waiver);
        expect(multihog.waiveFailedJobs(waiver).waiverId).toBe(first.waiverId);
        expect(first.run.status).toBe('queued');
        for (let attempt = 0; attempt < 4; attempt++) {
            const job = multihog.claimNextJob();
            expect(job.kind).toBe('prompt-snapshot');
            multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED' } });
            multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        }
        expect(() => multihog.waiveFailedJobs({ ...waiver, jobIds: [queued.promptSnapshotJobId], mutationId: 'waive-snapshot' }))
            .toThrow(expect.objectContaining({ code: 'PROMPT_SNAPSHOT_WAIVER_REJECTED' }));
        expect(multihog.claimNextJob({ kinds: ['narrator'] })).toBeNull();
    });

    test('bounds generation receipts without copying the prompt snapshot into them', () => {
        queue();
        multihog.database.exec('BEGIN IMMEDIATE');
        const insert = multihog.database.prepare(`INSERT INTO multihog_generation_receipts
            VALUES (?, 'checksum', '{}', ?, ?)`);
        for (let index = 0; index < 1_100; index++) insert.run(`old-${index}`, -index, Date.now());
        insert.run('expired', -2_000, 0);
        multihog.database.exec('COMMIT');
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        expect(multihog.getStatus().generationReceiptRows).toBe(1_000);
        expect(multihog.database.prepare('SELECT 1 FROM multihog_generation_receipts WHERE mutation_id = ?').get('expired'))
            .toBeUndefined();
        const receipt = multihog.database.prepare(`SELECT response_json FROM multihog_generation_receipts
            WHERE mutation_id LIKE 'prompt-snapshot:%'`).get();
        expect(Buffer.byteLength(receipt.response_json)).toBeLessThan(300);
    });

    test('repairs missing or edited projections but does not rewrite authoritative data on a clean restart', () => {
        const queued = queue();
        const projection = fs.readdirSync(path.join(directories.chats, 'sera')).find(name => name.endsWith('.jsonl'));
        const target = path.join(directories.chats, 'sera', projection);
        const original = fs.readFileSync(target, 'utf8');
        const sequence = multihog.database.prepare('SELECT max(sequence) AS sequence FROM user_commit_ledger').get();
        close(); open();
        expect(multihog.database.prepare('SELECT max(sequence) AS sequence FROM user_commit_ledger').get()).toEqual(sequence);
        fs.writeFileSync(target, 'unsupported external edit');
        chats.reconcileProjections();
        expect(fs.readFileSync(target, 'utf8')).toBe(original);
        fs.rmSync(target);
        chats.reconcileProjections();
        expect(fs.readFileSync(target, 'utf8')).toBe(original);
        expect(chats.getChat(chat.chatId).revision).toBe(queued.revision);
    });

    test.each(['aborted', 'finalized'])('restores an entire %s run from a verified base plus redo', async status => {
        await maintainRecoveryBases(chats);
        const profileRequest = { name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            expectedRevision: 0, mutationId: 'profile-create', secretRefs: { apiKey: 'api_key_openrouter' } };
        const profile = multihog.saveGenerationProfile(profileRequest);
        expect(multihog.saveGenerationProfile(profileRequest)).toEqual(profile);
        const queued = queue();
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken });
        expect(new GenerationCoordinator(multihog).runOnce()).toBe(1);
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        expect(narrator).not.toBeNull();
        if (status === 'aborted') {
            multihog.abortGeneration(queued.runId);
        } else {
            chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
                mutationId: 'finalize', payload: { mes: 'A committed reply.' } });
            let job;
            while ((job = multihog.claimNextJob())) multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
        }
        const before = multihog.getGenerationRun(queued.runId);
        expect(before.status).toBe(status);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'deliberately corrupt disposable test DB');
        recoverUserStateDatabase(directories);
        open();
        expect(multihog.getGenerationRun(queued.runId)).toEqual(before);
        expect(multihog.saveGenerationProfile(profileRequest)).toEqual(profile);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(status === 'aborted' ? 1 : 2);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
});

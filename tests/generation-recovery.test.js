import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executePostTurnJob } from '../src/multihog/post-turn-executor.js';
import { MultihogMutationReuseError } from '../src/multihog/errors.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import crypto from 'node:crypto';
import { measureProviderRequest } from '../src/multihog/provider-accounting.js';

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

    function accountingFixture() {
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const job = multihog.claimNextJob({ kinds: ['narrator'] });
        const context = { kind: 'generation', runId: queued.runId, jobId: job.id, leaseToken: job.leaseToken };
        const start = { phase: 'start', requestId: crypto.randomUUID(), footprint: measureProviderRequest({ model: 'test', messages: [{ role: 'user', content: 'Hello.' }] }) };
        return { queued, job, context, start };
    }

    test('provider accounting is leased, idempotent, bounded, and cascades with its owning run', () => {
        const { context, start, queued } = accountingFixture();
        expect(() => multihog.recordProviderAccounting({ ...context, leaseToken: 'wrong' }, start))
            .toThrow(expect.objectContaining({ code: 'GENERATION_JOB_LEASE_CONFLICT' }));
        const first = multihog.recordProviderAccounting(context, start);
        expect(multihog.recordProviderAccounting(context, start)).toEqual(first);
        expect(() => multihog.recordProviderAccounting(context, { ...start, footprint: { ...start.footprint, wireBytes: 1 } }))
            .toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSED' }));
        const seed = multihog.database.prepare(`INSERT INTO multihog_provider_accounting VALUES (?, ?, NULL, ?, ?, NULL, 'completed', 'missing', 1, 1)`);
        multihog.database.exec('BEGIN IMMEDIATE');
        for (let index = 0; index < 4096; index++) seed.run(`old-${index}`, queued.runId, context.jobId, JSON.stringify(start.footprint));
        multihog.database.exec('COMMIT');
        multihog.recordProviderAccounting(context, { ...start, requestId: crypto.randomUUID() });
        expect(multihog.database.prepare('SELECT COUNT(*) AS count FROM multihog_provider_accounting').get().count).toBe(4096);
        expect(multihog.database.prepare("SELECT id FROM multihog_provider_accounting WHERE id='old-0'").get()).toBeUndefined();
        multihog.database.prepare('DELETE FROM multihog_generation_runs WHERE id=?').run(queued.runId);
        expect(multihog.database.prepare('SELECT COUNT(*) AS count FROM multihog_provider_accounting').get().count).toBe(0);
    });

    test('restart expires an unfinished provider measurement without changing a completed request', () => {
        const { context, start, queued } = accountingFixture();
        const completed = { ...start, requestId: crypto.randomUUID() };
        multihog.recordProviderAccounting(context, completed);
        multihog.recordProviderAccounting(context, { phase: 'finish', requestId: completed.requestId, outcome: 'completed' });
        multihog.recordProviderAccounting(context, start);
        const deadline = multihog.database.prepare('SELECT lease_expires_at FROM multihog_generation_jobs WHERE id=?')
            .get(context.jobId).lease_expires_at;
        close();
        open();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
        try {
            expect(multihog.claimNextJob()).toBeNull();
            expect(multihog.getGenerationRun(queued.runId).providerAccounting.at(-1).status).toBe('pending');
            clock.mockReturnValue(deadline);
            expect(() => multihog.recordProviderAccounting(context, { ...start, requestId: crypto.randomUUID() }))
                .toThrow(expect.objectContaining({ code: 'GENERATION_JOB_LEASE_CONFLICT' }));
            expect(multihog.claimNextJob()).toBeNull();
            expect(multihog.getGenerationRun(queued.runId).providerAccounting).toMatchObject([
                { requestId: completed.requestId, status: 'completed', usageStatus: 'missing' },
                { requestId: start.requestId, status: 'cancelled', usageStatus: 'missing', usage: null },
            ]);
            expect(multihog.recordProviderAccounting(context, { phase: 'finish', requestId: start.requestId,
                outcome: 'completed', usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 } }))
                .toMatchObject({ status: 'completed', usageStatus: 'reported' });
        } finally { clock.mockRestore(); }
    });

    test('request metrics and late reported usage survive corruption replay without changing frozen prompts', async () => {
        const { context, start, queued } = accountingFixture();
        await maintainRecoveryBases(chats);
        const snapshot = multihog.getGenerationRun(queued.runId).promptSnapshot;
        multihog.recordProviderAccounting(context, start);
        // Trailers may arrive after the execution lease was released.
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status='succeeded', lease_token=NULL WHERE id=?").run(context.jobId);
        const finish = { phase: 'finish', requestId: start.requestId, outcome: 'completed', usageStatus: 'reported',
            usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15, inputDetails: {}, outputDetails: { reasoning_tokens: 2 } } };
        const result = multihog.recordProviderAccounting(context, finish);
        expect(multihog.recordProviderAccounting(context, finish)).toEqual(result);
        const expected = multihog.getGenerationRun(queued.runId).providerAccounting;
        expect(expected[0]).toMatchObject({ status: 'completed', usage: { totalTokens: 15 } });
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable accounting DB');
        recoverUserStateDatabase(directories); open();
        expect(multihog.getGenerationRun(queued.runId).providerAccounting).toEqual(expected);
        expect(multihog.getGenerationRun(queued.runId).promptSnapshot).toEqual(snapshot);
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test.each([false, true])('atomic lore completion recovers book, scope, undo and effects after corruption (renamed: %s)', async renamed => {
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'lore-recovery-finalize', payload: { mes: 'Mira welcomes you.', is_user: false } });
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ? AND kind <> 'lorebook-agent'")
            .run(queued.runId);
        const job = multihog.claimNextJob({ kinds: ['lorebook-agent'] });
        await maintainRecoveryBases(chats);
        multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, loreRepository: lore,
            loreWrite: { expectedScopeRevision: 0, operations: [{ op: 'create', book: 'Recovered NPCs',
                category: 'NPC', label: 'Mira', keys: ['Mira', 'Ferry keeper'], content: 'She keeps the river crossing.' }],
                scopeState: { activeRouterKeys: ['$created:0'], campaignBooks: ['Recovered NPCs'] } },
            componentWrites: [{ component: 'scheduler', expectedRevision: 0,
                operations: [{ type: 'set', path: 'routerLastRunChatLength', value: 2 }] }] });
        let bookName = 'Recovered NPCs';
        if (renamed) {
            const original = lore.listBooks().find(book => book.name === bookName);
            bookName = 'River Keepers';
            lore.renameBook({ bookId: original.id, name: bookName, expectedRevision: original.revision, mutationId: 'recover-rename' });
        }
        const expectedBook = lore.getBook(bookName);
        const expectedScope = lore.getScopeState(chat.chatId);
        const expectedHistory = lore.listHistory(chat.chatId);
        const expectedScheduler = multihog.getComponent('campaign', chat.chatId, 'scheduler');
        const variantId = multihog.getGenerationRun(queued.runId).selectedVariantId;
        const expectedEffect = multihog.database.prepare('SELECT * FROM multihog_variant_effect_sets WHERE variant_id = ?').get(variantId);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable atomic lore DB');
        recoverUserStateDatabase(directories);
        open();
        expect(lore.getBook(bookName)).toEqual(expectedBook);
        if (renamed) {
            expect(lore.getBook('Recovered NPCs')).toBeNull();
            expect(fs.existsSync(path.join(directories.worlds, 'Recovered NPCs.json'))).toBe(false);
            expect(fs.existsSync(path.join(directories.worlds, 'River Keepers.json'))).toBe(false);
        }
        expect(lore.getScopeState(chat.chatId)).toEqual(expectedScope);
        expect(lore.listHistory(chat.chatId)).toEqual(expectedHistory);
        expect(multihog.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(expectedScheduler);
        expect(multihog.database.prepare('SELECT * FROM multihog_variant_effect_sets WHERE variant_id = ?').get(variantId)).toEqual(expectedEffect);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('succeeded');
        expect(lore.searchEntries('river crossing', { scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.verifySearchIndex()).toBe(true);
        expect(lore.getStatus().dirtyBooks).toBe(0);
    });

    test('acknowledged keyword effects and job success survive primary corruption together', async () => {
        const book = lore.replaceBook('NPCs', { entries: { 0: { uid: 0, comment: 'Mira', key: ['Mira'],
            content: 'Ferry keeper.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const id = book.data.entries[0].extensions.multihogStableId;
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'keyword-recovery-finalize', payload: { mes: 'Mira welcomes you.', is_user: false } });
        const map = multihog.claimNextJob({ kinds: ['map-and-relationships'] });
        multihog.completeJob({ jobId: map.id, leaseToken: map.leaseToken,
            ...executePostTurnJob({ repository: multihog, chats, lore, job: map }) });
        await maintainRecoveryBases(chats);
        const keyword = multihog.claimNextJob({ kinds: ['keyword-activation'] });
        multihog.completeJob({ jobId: keyword.id, leaseToken: keyword.leaseToken,
            ...executePostTurnJob({ repository: multihog, chats, lore, job: keyword }) });
        const expected = lore.getScopeState(chat.chatId);
        expect(expected.value.keywordActivatedKeys).toEqual([id]);
        const effect = multihog.database.prepare('SELECT * FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(multihog.getGenerationRun(queued.runId).selectedVariantId);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable keyword DB');
        recoverUserStateDatabase(directories);
        open();
        expect(lore.getScopeState(chat.chatId)).toEqual(expected);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.id === keyword.id).status).toBe('succeeded');
        expect(multihog.database.prepare('SELECT * FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(multihog.getGenerationRun(queued.runId).selectedVariantId)).toEqual(effect);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test.each(['beforeRedo', 'afterRedo', 'beforeCommit', 'afterCommit'])(
        'queue retries across %s retain exactly one user message, run, and draft', boundary => {
            chats.testHooks[boundary] = () => { throw new Error(`injected:${boundary}`); };
            expect(() => queue()).toThrow(`injected:${boundary}`);
            expect(chats.getChat(chat.chatId).messages).toHaveLength(boundary === 'afterCommit' ? 1 : 0);
            chats.testHooks = {};
            close(); open();
            const result = queue();
            expect(queue()).toEqual(result);
            const current = chats.getChat(chat.chatId);
            expect(current.messages).toHaveLength(1);
            expect(current.messages[0].message_id).toBe(result.userMessageId);
            expect(current.drafts).toHaveLength(1);
            expect(multihog.database.prepare('SELECT count(*) AS count FROM multihog_generation_runs').get().count).toBe(1);
            expect(multihog.getGenerationRun(result.runId).jobs).toHaveLength(3);
            const receipt = chats.database.prepare('SELECT * FROM chat_mutation_receipts WHERE mutation_id = ?').get('queue-turn');
            expect(chats.redo.hasCommit(receipt.commit_sequence, 'queue-turn')).toBe(true);
        });

    test.each(['beforeRedo', 'afterRedo', 'beforeCommit', 'afterCommit'])(
        'assistant promotion retries across %s retain one variant and one post-turn graph', boundary => {
            const queued = queue();
            new GenerationCoordinator(multihog).runOnce();
            const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
            const request = { runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
                mutationId: 'fault-finalize', payload: { mes: 'Committed once.' } };
            chats.testHooks[boundary] = () => { throw new Error(`injected:${boundary}`); };
            expect(() => chats.finalizeGeneration(request)).toThrow(`injected:${boundary}`);
            expect(chats.getChat(chat.chatId).messages).toHaveLength(boundary === 'afterCommit' ? 2 : 1);
            chats.testHooks = {};
            close(); open();
            const result = chats.finalizeGeneration(request);
            expect(chats.finalizeGeneration(request)).toEqual(result);
            expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
            expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
            expect(chats.listMessageVariants({ chatId: chat.chatId, messageId: queued.assistantMessageId }).variants).toHaveLength(1);
            const jobs = multihog.getGenerationRun(queued.runId).jobs;
            expect(new Set(jobs.map(job => job.kind)).size).toBe(jobs.length);
            expect(jobs.some(job => job.kind === 'state-tracker')).toBe(true);
            const receipt = chats.database.prepare('SELECT * FROM chat_mutation_receipts WHERE mutation_id = ?').get('fault-finalize');
            expect(chats.redo.hasCommit(receipt.commit_sequence, 'fault-finalize')).toBe(true);
        });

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
        let now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            const queued = queue();
            const retryDelays = [1_000, 5_000, 30_000];
            for (let attempt = 1; attempt <= 4; attempt++) {
                const job = multihog.claimNextJob({ leaseMs: 1_000 });
                expect(job.attempts).toBe(attempt);
                if (attempt === 1) {
                    close();
                    open();
                }
                now += 999;
                expect(multihog.claimNextJob()).toBeNull();
                expect(multihog.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).status)
                    .toBe('running');
                now += 1;
                expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken }))
                    .toThrow(expect.objectContaining({ code: 'GENERATION_JOB_LEASE_CONFLICT' }));
                expect(multihog.claimNextJob()).toBeNull();
                if (attempt <= retryDelays.length) {
                    now += retryDelays[attempt - 1] - 1;
                    expect(multihog.claimNextJob()).toBeNull();
                    now += 1;
                }
            }
            const run = multihog.getGenerationRun(queued.runId);
            expect(run.status).toBe('barrier_failed');
            expect(run.jobs.find(job => job.kind === 'pre-prompt-context')).toMatchObject({
                status: 'failed', attempts: 4, error: { code: 'GENERATION_JOB_LEASE_EXPIRED' },
            });
            expect(multihog.claimNextJob()).toBeNull();
        } finally {
            clock.mockRestore();
        }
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

    test.each(['beforeRedo', 'afterRedo', 'beforeCommit', 'afterCommit'])(
        'revision-bound retry is idempotent across %s and never resets attempts twice', boundary => {
            const queued = queue();
            multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'failed', attempt_count = 4 WHERE id = ?")
                .run(queued.prePromptJobId);
            multihog.database.prepare("UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?").run(queued.runId);
            const before = multihog.getGenerationRun(queued.runId);
            const contract = { expectedRevision: queued.revision, mutationId: 'revisioned-retry' };
            expect(() => multihog.retryGeneration(queued.runId, { ...contract, expectedRevision: chat.revision, mutationId: 'stale-retry' }))
                .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
            expect(multihog.getGenerationRun(queued.runId)).toEqual(before);
            multihog.testHooks[boundary] = () => { throw new Error(`injected:${boundary}`); };
            expect(() => multihog.retryGeneration(queued.runId, contract)).toThrow(`injected:${boundary}`);
            multihog.testHooks = {};
            close(); open();
            expect(multihog.retryGeneration(queued.runId, contract).retried).toBe(1);
            const claimed = multihog.claimNextJob({ kinds: ['pre-prompt-context'] });
            expect(claimed.attempts).toBe(1);
            expect(multihog.retryGeneration(queued.runId, contract).retried).toBe(1);
            expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.id === claimed.id))
                .toMatchObject({ status: 'running', attempts: 1 });
            expect(() => multihog.retryGeneration(queued.runId, { ...contract, expectedRevision: queued.revision + 1 }))
                .toThrow(MultihogMutationReuseError);
            expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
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
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
        let job;
        while ((job = multihog.claimNextJob())) multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(() => multihog.retryGeneration(queued.runId))
            .toThrow(expect.objectContaining({ code: 'GENERATION_RETRY_NOT_FAILED' }));
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
    });

    test('post-turn retries use exactly 1s/5s/30s delays and stale waivers name only the failed jobs', () => {
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'barrier-finalize', payload: { mes: 'The acknowledged reply.' } });
        const delays = [1_000, 5_000, 30_000];
        let failedJob;
        for (let index = 0; index < 4; index++) {
            const job = multihog.claimNextJob();
            expect(job.attempts).toBe(index + 1);
            const before = Date.now();
            const run = multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED' } });
            failedJob = run.jobs.find(item => item.id === job.id);
            if (index < 3) {
                expect(failedJob.nextAttemptAt).toBeGreaterThanOrEqual(before + delays[index]);
                expect(failedJob.nextAttemptAt).toBeLessThanOrEqual(Date.now() + delays[index]);
                expect(multihog.claimNextJob()).toBeNull();
                multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
            }
        }
        const waiver = { runId: queued.runId, jobIds: [failedJob.id], inputRevisions: queued.inputRevisions,
            mutationId: 'waive-named-post-turn' };
        expect(() => multihog.waiveFailedJobs({ ...waiver, inputRevisions: {}, mutationId: 'stale-waiver' }))
            .toThrow(expect.objectContaining({ code: 'STALE_WAIVER_REVISION_CONFLICT' }));
        expect(() => multihog.waiveFailedJobs({ ...waiver, jobIds: [queued.narratorJobId], mutationId: 'wrong-waiver' }))
            .toThrow(expect.objectContaining({ code: 'INVALID_STALE_WAIVER' }));
        const first = multihog.waiveFailedJobs(waiver);
        expect(multihog.waiveFailedJobs(waiver).waiverId).toBe(first.waiverId);
        expect(first.run.jobs.find(job => job.id === failedJob.id).status).toBe('waived');
        expect(first.run.jobs.filter(job => job.status === 'waived')).toHaveLength(1);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
        let job;
        while ((job = multihog.claimNextJob())) multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The acknowledged reply.');
    });

    test('acknowledged scope log-clear intent and receipt survive primary corruption', async () => {
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: 0, mutationId: 'log-clear-seed',
            state: { routerLog: [{ reason: 'Log to clear' }], pinnedRouterKeys: ['NPC:42'] } });
        await maintainRecoveryBases(chats);
        const request = { scopeId: chat.chatId, action: 'clear-log', expectedRevision: 1, mutationId: 'covered-log-clear' };
        const result = lore.commitScopeIntent(request);
        close(); fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable log DB');
        recoverUserStateDatabase(directories); open();
        expect(lore.commitScopeIntent(request)).toMatchObject({ revision: result.revision, idempotent: true });
        expect(lore.getScopeState(chat.chatId).value).toMatchObject({ routerLog: [], pinnedRouterKeys: ['NPC:42'] });
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('acknowledged scope activation intent and receipt survive primary corruption', async () => {
        const book = lore.replaceBook('Scope People', { entries: { 0: { comment: 'Sera', content: 'A captain.' } } }, { scopeId: chat.chatId });
        const id = book.data.entries[0].extensions.multihogStableId;
        await maintainRecoveryBases(chats);
        const request = { scopeId: chat.chatId, id, action: 'set-pin', pinned: true, expectedRevision: 0, mutationId: 'covered-pin' };
        const result = lore.commitScopeIntent(request);
        close(); fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable scope DB');
        recoverUserStateDatabase(directories); open();
        expect(lore.commitScopeIntent(request)).toMatchObject({ revision: result.revision, idempotent: true });
        expect(lore.getScopeView(chat.chatId).scopeState.value.pinnedRouterKeys).toEqual([id]);
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('revisioned lore undo and its receipt survive primary corruption and restart', async () => {
        const created = lore.replaceBook('History People', { entries: { 0: { uid: 0, comment: 'Sera', key: ['Sera'],
            content: 'Original', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const id = created.data.entries[0].extensions.multihogStableId;
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'lore-pass', operations: [{ op: 'replace', id, content: 'Changed' }] });
        await maintainRecoveryBases(chats);
        const request = { scopeId: chat.chatId, action: 'undo', expectedRevision: lore.inspectHistory(chat.chatId).revision,
            mutationId: 'covered-lore-undo' };
        const result = lore.commitHistory(request);
        const state = lore.inspectHistory(chat.chatId);
        close(); fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable lore history DB');
        recoverUserStateDatabase(directories); open();
        expect(lore.inspectHistory(chat.chatId)).toEqual(state);
        expect(lore.readEntries([id])[0].entry.content).toBe('Original');
        expect(lore.commitHistory(request)).toMatchObject({ idempotent: true, revision: result.revision, historyId: result.historyId });
        expect(lore.verifySearchIndex()).toBe(true);
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('lore history cannot rewind a campaign with unfinished durable work', () => {
        const created = lore.replaceBook('History People', { entries: { 0: { comment: 'Sera', content: 'Original' } } }, { scopeId: chat.chatId });
        const id = created.data.entries[0].extensions.multihogStableId;
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'idle-lore-pass', operations: [{ op: 'replace', id, content: 'Changed' }] });
        const request = { scopeId: chat.chatId, action: 'undo', expectedRevision: lore.inspectHistory(chat.chatId).revision, mutationId: 'blocked-undo' };
        queue();
        expect(() => lore.commitHistory(request)).toThrow('Finish or cancel');
        expect(lore.readEntries([id])[0].entry.content).toBe('Changed');
        expect(lore.database.prepare('SELECT 1 FROM mutation_receipts WHERE mutation_id = ?').get('blocked-undo')).toBeUndefined();
    });

    test('acknowledged Tracker undo restores both lore maps and history after primary corruption', async () => {
        const oldMap = { version: 3, site: 'Mine', kind: 'DUNGEON',
            areas: [{ id: 'shaft', name: 'Shaft', knowledge: 'KNOWN', geometry: ['old occupancy'], connections: [] }], assets: [] };
        const newMap = { ...oldMap, areas: [{ id: 'shaft', name: 'Shaft', knowledge: 'KNOWN', geometry: ['new occupancy'], connections: [] }] };
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'seed-mine', operations: [{
            op: 'create', book: 'Arbitrary map title', category: 'LOC', label: 'Mine',
            fields: { Overview: 'Keep this.' }, content: '', map: { document: oldMap },
        }] });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        for (let revision = 0; revision < 2; revision++) multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
            component: 'tracker', expectedRevision: revision, mutationId: `history-source-${revision}`,
            operations: [{ type: 'set', path: 'currentMemo', value: revision ? 'After' : 'Before' }] });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'update-mine', operations: [
            { op: 'setMap', id, document: newMap },
        ] });
        await maintainRecoveryBases(chats);
        const view = multihog.listTrackerHistory(chat.chatId);
        const request = { chatId: chat.chatId, expectedRevision: view.revision, token: view.token,
            mutationId: 'covered-map-undo', action: 'undo' };
        const result = multihog.changeTrackerHistory(request);
        const before = multihog.listTrackerHistory(chat.chatId);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable history DB');
        recoverUserStateDatabase(directories);
        open();
        expect(multihog.listTrackerHistory(chat.chatId)).toEqual(before);
        expect(multihog.changeTrackerHistory(request)).toEqual(result);
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value.currentMemo).toBe('Before');
        expect(JSON.stringify(lore.getMap(id).document)).toContain('old occupancy');
        expect(lore.verifySearchIndex()).toBe(true);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('aborting a checkpointed run is included in corrupt-primary recovery', async () => {
        const queued = queue();
        chats.checkpointStream({ draftId: queued.draftId, expectedDraftRevision: 1,
            mutationId: 'base-partial', payload: { mes: 'An interrupted reply.' } });
        await maintainRecoveryBases(chats);
        multihog.abortGeneration(queued.runId);
        const before = multihog.getGenerationRun(queued.runId);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable DB');
        recoverUserStateDatabase(directories);
        open();
        expect(multihog.getGenerationRun(queued.runId)).toEqual(before);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('a recreated Narrator retry draft is included in corrupt-primary recovery', async () => {
        const queued = queue();
        multihog.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(queued.draftId);
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'failed', attempt_count = 4 WHERE id = ?")
            .run(queued.narratorJobId);
        multihog.database.prepare("UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?").run(queued.runId);
        await maintainRecoveryBases(chats);
        const retried = multihog.retryGeneration(queued.runId);
        const draftId = retried.run.draftId;
        expect(draftId).toBeTruthy();
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable DB');
        recoverUserStateDatabase(directories);
        open();
        expect(multihog.getGenerationRun(queued.runId).draftId).toBe(draftId);
        expect(chats.getChat(chat.chatId).drafts[0].draftId).toBe(draftId);
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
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

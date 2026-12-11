import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { MULTIHOG_COMPONENTS, stateAuthorityForKey } from '../public/scripts/multihog/schema-registry.js';
import { extractDungeonMapSection, parseDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { executeMapEvolutionJob } from '../src/multihog/map-evolution-executor.js';
import { executeLorebookAgentJob } from '../src/multihog/lorebook-agent-executor.js';

const SECRET = 'sk-modeled-agent-test';

describe('complete server-owned modeled-agent pipeline', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-modeled-agents-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign', messages: [], mutationId: 'create' });
        fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify({ api_key_openrouter: SECRET }));
    });

    afterEach(() => {
        multihog?.close();
        chats?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function commit(component, operations, mutationId) {
        const groups = new Map();
        for (const operation of operations) {
            const owner = stateAuthorityForKey(operation.path.split('.')[0]);
            if (!owner) throw new Error(`Unassigned test field ${operation.path}`);
            if (!groups.has(owner)) groups.set(owner, []);
            groups.get(owner).push(operation);
        }
        for (const [owner, ownedOperations] of groups) {
            const scope = owner === MULTIHOG_COMPONENTS.GLOBAL_CONFIG ? 'global' : 'campaign';
            const scopeId = scope === 'global' ? 'current' : chat.chatId;
            const current = multihog.getComponent(scope, scopeId, owner);
            multihog.commitComponent({ scope, scopeId, component: owner,
                expectedRevision: current.revision, mutationId: `${mutationId}-${owner}`, operations: ownedOperations });
        }
    }

    function finalizedTurn(agentProfileIds = {}) {
        const profile = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile',
        });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'queue', profileId: profile.id,
            agentProfileIds,
            userMessage: { name: 'Player', is_user: true, mes: 'Ask after Captain Venn.' } });
        const pre = multihog.claimNextJob();
        multihog.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize', payload: { name: 'Narrator', is_user: false, mes: 'Sera looks up.' } });
        return queued;
    }

    function claimLoreCompletion(kind = 'lorebook-agent') {
        const queued = finalizedTurn();
        // Isolate completion from provider execution and the earlier jobs in this fixture.
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ? AND kind <> ?")
            .run(queued.runId, kind);
        const job = multihog.claimNextJob({ kinds: [kind] });
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        return { queued, job, scheduler, request: { jobId: job.id, leaseToken: job.leaseToken, loreRepository: lore,
            loreWrite: { expectedScopeRevision: 0, operations: [{ op: 'create', book: 'Atomic NPCs', category: 'NPC',
                label: 'Mira', keys: ['Mira'], content: 'A ferry keeper.' }],
                scopeState: { activeRouterKeys: ['$created:0'], campaignBooks: ['Atomic NPCs'] } },
            componentWrites: [{ component: MULTIHOG_COMPONENTS.SCHEDULER, expectedRevision: scheduler.revision,
                operations: [{ type: 'set', path: 'routerLastRunChatLength', value: 2 }] }] } };
    }

    test('lore rows, scope, history, watermark and job success roll back and retry together', () => {
        const { queued, job, scheduler, request } = claimLoreCompletion();
        multihog.testHooks.beforeCommit = () => { throw new Error('atomic lore failure'); };
        expect(() => multihog.completeJob(request)).toThrow('atomic lore failure');
        delete multihog.testHooks.beforeCommit;
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(lore.getScopeState(chat.chatId).revision).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('running');
        expect(fs.existsSync(path.join(directories.worlds, 'Atomic NPCs.json'))).toBe(false);
        const result = multihog.completeJob(request);
        const committed = result.jobs.find(item => item.id === job.id);
        expect(committed.status).toBe('succeeded');
        expect(committed.output).toMatchObject({ changed: true, affectedIds: [expect.stringMatching(/^NPC:/)] });
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toEqual(committed.output.affectedIds);
        expect(lore.getStatus().dirtyBooks).toBe(0);
        expect(multihog.completeJob(request).jobs.find(item => item.id === job.id)).toEqual(committed);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('a concurrent scheduler edit rejects the complete lore pass without partial lore writes', () => {
        const { job, request } = claimLoreCompletion();
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [{ type: 'set', path: 'routerLastRunChatLength', value: 42 }], 'hand-edit');
        expect(() => multihog.completeJob(request)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value.routerLastRunChatLength).toBe(42);
        expect(multihog.getGenerationRun(job.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('scoped lore completions stay current without projecting to worlds/*.json and remain idempotent', () => {
        const { request, job } = claimLoreCompletion();
        lore.testHooks.beforeProjectionPublish = () => { throw new Error('projection publication failure'); };
        const committed = multihog.completeJob(request);
        expect(committed.jobs.find(item => item.id === job.id).status).toBe('succeeded');
        expect(lore.getStatus()).toMatchObject({ dirtyBooks: 0, writable: true });
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        delete lore.testHooks.beforeProjectionPublish;
        multihog.completeJob(request);
        expect(lore.getStatus()).toMatchObject({ dirtyBooks: 0, writable: true });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('a job cannot redirect lore mutations into another scope or take over its book name', () => {
        const foreign = lore.replaceBook('Foreign NPCs', { entries: { 0: { uid: 0, comment: 'Keep me', content: 'Untouched' } } },
            { scopeId: 'foreign-scope' });
        const id = foreign.data.entries[0].extensions.multihogStableId;
        const { request } = claimLoreCompletion();
        for (const operations of [[{ op: 'replace', id, content: 'Wrong campaign' }],
            [{ op: 'create', book: 'Foreign NPCs', label: 'Wrong campaign', category: 'NPC', content: 'Wrong' }]]) {
            expect(() => multihog.completeJob({ ...request, loreWrite: { ...request.loreWrite, operations } }))
                .toThrow(expect.objectContaining({ code: 'JOB_LORE_SCOPE_CONFLICT' }));
        }
        expect(lore.getBook('Foreign NPCs')).toEqual(foreign.data);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
    });

    test('lore transaction views reject unowned databases and cannot escape their synchronous callback', () => {
        expect(() => lore.withTransaction(multihog.database, () => {})).toThrow('active transaction');
        multihog.database.exec('BEGIN IMMEDIATE');
        let view;
        try {
            lore.withTransaction(multihog.database, transaction => {
                view = transaction;
                expect(() => transaction.close()).toThrow('cannot close');
            });
            expect(() => view.catalog({ scopeId: chat.chatId })).toThrow();
            expect(() => lore.withTransaction(multihog.database, () => Promise.resolve())).toThrow('must not yield');
        } finally { multihog.database.exec('ROLLBACK'); }
    });

    function loreExecutorFixture() {
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerEnabled', value: true },
            { type: 'set', path: 'routerRunEvery', value: 1 },
        ], 'enable-lore-executor');
        lore.replaceBook('Scoped NPCs', { entries: { 0: { uid: 0, comment: 'Sera', key: ['Sera'],
            content: 'Original lore.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        const { job } = claimLoreCompletion();
        return { id, job, args: { repository: multihog, chats, lore, job, directories, readSecret: () => SECRET } };
    }

    function scheduledCleanupFixture({ count = 1, every = 2, threshold = false, enabled = true, frameworkEnabled = true,
        paused = false, runEvery = 1 } = {}) {
        commit(MULTIHOG_COMPONENTS.GLOBAL_CONFIG, [
            { type: 'set', path: 'enabled', value: frameworkEnabled },
            { type: 'set', path: 'routerEnabled', value: enabled },
            { type: 'set', path: 'routerPaused', value: paused },
            { type: 'set', path: 'routerRunEvery', value: runEvery },
            { type: 'set', path: 'routerCleanupEvery', value: every },
            { type: 'set', path: 'routerCleanupUseThreshold', value: threshold },
        ], 'cleanup-config');
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [{ type: 'set', path: 'routerCompletedPasses', value: count }], 'cleanup-count');
        lore.replaceBook('Cleanup NPCs', { entries: { 0: { uid: 0, comment: 'Sera', key: ['Sera'],
            content: '[CORE]Species: Human[/CORE]\n[Day 1] A captain with a lengthy repeating chronicle.',
            extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        const queued = finalizedTurn();
        multihog.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded'
            WHERE run_id = ? AND kind NOT IN ('lorebook-agent', 'lorebook-cleanup', 'world-progression-recheck')`).run(queued.runId);
        const job = multihog.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: multihog, chats, lore, directories, readSecret: () => SECRET };
        return { id, job, queued, args };
    }

    test.each([{ enabled: false }, { frameworkEnabled: false }, { paused: true }, { runEvery: 2 }])(
        'skipped automatic passes never count or schedule cleanup: %j', async options => {
            const { args, job } = scheduledCleanupFixture(options);
            const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
            const provider = { async *dispatch() { throw new Error('unexpected provider request'); } };
            await executeLorebookAgentJob({ ...args, job, provider });
            const cleanup = multihog.claimNextJob({ kinds: ['lorebook-cleanup'] });
            await executeLorebookAgentJob({ ...args, job: cleanup, provider });
            expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(before);
        });

    test.each([0, 1])('cleanup cadence counts committed automatic passes, not attempts (previous count: %s)', async count => {
        const { job, queued, args } = scheduledCleanupFixture({ count });
        const provider = { async *dispatch() { yield { type: 'tool_call', name: 'commit', arguments: '{}' }; } };
        const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        multihog.testHooks.beforeCommit = () => { throw new Error('fail before automatic commit'); };
        await expect(executeLorebookAgentJob({ ...args, job, provider })).rejects.toThrow('fail before automatic commit');
        delete multihog.testHooks.beforeCommit;
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(before);
        expect(multihog.claimNextJob({ kinds: ['lorebook-cleanup'] })).toBeNull();
        await executeLorebookAgentJob({ ...args, job, provider });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value.routerCompletedPasses).toBe(count + 1);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).output)
            .toMatchObject({ passCount: count + 1, cleanupDue: count === 1 });
        const cleanup = multihog.claimNextJob({ kinds: ['lorebook-cleanup'] });
        expect(cleanup).toMatchObject({ required: true, dependencies: [job.id] });
        expect(multihog.claimNextJob({ kinds: ['world-progression-recheck'] })).toBeNull();
        if (!count) {
            const result = await executeLorebookAgentJob({ ...args, job: cleanup,
                provider: { async *dispatch() { throw new Error('unexpected cleanup request'); } } });
            expect(result.jobs.find(row => row.id === cleanup.id).output.skipped).toBe('cleanup_not_due');
        }
    });

    test('due cleanup resumes after restart and atomically preserves protected lore, count and the required barrier', async () => {
        const { job, queued, id } = scheduledCleanupFixture();
        await executeLorebookAgentJob({ repository: multihog, chats, lore, directories, job, readSecret: () => SECRET,
            provider: { async *dispatch() { yield { type: 'tool_call', name: 'commit', arguments: '{}' }; } } });
        multihog.close();
        multihog = new MultihogRepository(directories.root);
        const cleanup = multihog.claimNextJob({ kinds: ['lorebook-cleanup'] });
        const before = lore.readEntries([id])[0];
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        const args = { repository: multihog, chats, lore, directories, job: cleanup, readSecret: () => SECRET };
        const provider = () => {
            let round = 0;
            return { async *dispatch(request) {
                expect(Object.keys(request.tools.find(tool => tool.function.name === 'commit').function.parameters.properties))
                    .toEqual(['rewrite', 'consolidate']);
                if (round++ === 0) yield { type: 'tool_call', name: 'read_entry', arguments: JSON.stringify({ id }) };
                else yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ rewrite: [{ id, content: '[Day 1] Captain.' }] }) };
            } };
        };
        multihog.testHooks.beforeCommit = () => { throw new Error('cleanup commit failure'); };
        await expect(executeLorebookAgentJob({ ...args, provider: provider() })).rejects.toThrow('cleanup commit failure');
        delete multihog.testHooks.beforeCommit;
        expect(lore.readEntries([id])[0]).toEqual(before);
        expect(multihog.claimNextJob({ kinds: ['world-progression-recheck'] })).toBeNull();
        const result = await executeLorebookAgentJob({ ...args, provider: provider() });
        expect(result.jobs.find(row => row.id === cleanup.id)).toMatchObject({ status: 'succeeded', output: { changed: true } });
        expect(lore.readEntries([id])[0].renderedCore).toContain('Species: Human');
        expect(lore.readEntries([id])[0].entry.content).toContain('[Day 1] Captain.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
        const recheck = multihog.claimNextJob({ kinds: ['world-progression-recheck'] });
        expect(recheck.dependencies).toEqual([cleanup.id]);
        multihog.completeJob({ jobId: recheck.id, leaseToken: recheck.leaseToken, output: { skipped: 'test' } });
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
    });

    test('repeated required cleanup failure blocks the next generation without erasing the normal pass', async () => {
        const { job, queued, args } = scheduledCleanupFixture();
        await executeLorebookAgentJob({ ...args, job,
            provider: { async *dispatch() { yield { type: 'tool_call', name: 'commit', arguments: '{}' }; } } });
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        for (let attempt = 0; attempt < 4; attempt++) {
            const cleanup = multihog.claimNextJob({ kinds: ['lorebook-cleanup'] });
            multihog.completeJob({ jobId: cleanup.id, leaseToken: cleanup.leaseToken,
                error: { code: 'CLEANUP_TEST_FAILURE', message: 'Provider unavailable.' } });
            if (attempt < 3) multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(cleanup.id);
        }
        expect(multihog.getGenerationRun(queued.runId)).toMatchObject({ status: 'barrier_failed' });
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
        expect(multihog.claimNextJob({ kinds: ['world-progression-recheck'] })).toBeNull();
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
    });

    test('due cleanup with no threshold candidates completes locally without a provider request', async () => {
        const { job, queued, args } = scheduledCleanupFixture({ threshold: true });
        await executeLorebookAgentJob({ ...args, job,
            provider: { async *dispatch() { yield { type: 'tool_call', name: 'commit', arguments: '{}' }; } } });
        const cleanup = multihog.claimNextJob({ kinds: ['lorebook-cleanup'] });
        await executeLorebookAgentJob({ ...args, job: cleanup,
            provider: { async *dispatch() { throw new Error('unexpected provider request'); } } });
        expect(multihog.getGenerationRun(queued.runId).jobs.find(row => row.id === cleanup.id).output.skipped).toBe('no_cleanup_candidates');
    });

    test.each([false, true])('automatic story window honors user-turn lookback and a zero watermark (since last pass: %s)', async sinceLastRun => {
        chat = chats.createChat({ kind: 'character', ownerKey: 'lookback', name: 'Lookback fixture', mutationId: 'lookback-chat',
            messages: [{ is_user: true, mes: 'First question must survive a zero watermark.' },
                { is_user: false, mes: 'First answer.' }, { is_system: true, mes: 'Tool bookkeeping one.' },
                { is_system: true, mes: 'Tool bookkeeping two.' }, { is_user: true, mes: 'Previous question.' },
                { is_user: false, mes: 'Previous answer.' }] });
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerLookbackSinceLastRun', value: sinceLastRun },
            { type: 'set', path: 'routerLookbackSinceLastUser', value: false },
            { type: 'set', path: 'routerLookback', value: 1 },
        ], 'story-window');
        const { args } = loreExecutorFixture();
        await executeLorebookAgentJob({ ...args, provider: { async *dispatch(input) {
            const narrative = input.messages[1].content.split('## NARRATIVE SINCE LAST PASS\n')[1];
            expect(narrative).toContain('Ask after Captain Venn.');
            expect(narrative.includes('First question must survive')).toBe(sinceLastRun);
            expect(narrative.includes('Previous question.')).toBe(sinceLastRun);
            yield { type: 'tool_call', name: 'commit', arguments: '{}' };
        } } });
    });

    test.each([false, true])('automatic core updates enforce Combat Profile-only identity rules (forbidden Species: %s)', async forbidden => {
        const { args, id } = loreExecutorFixture();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'core-seed', operations: [
            { op: 'setFields', id, fields: { Species: 'Human', Body: 'Old look', 'Worn Equipment': 'Old coat', 'Combat Profile': 'Old stats' } },
            { op: 'replace', id, content: 'Old story.' },
        ] });
        const action = { appearance: [{ id, content: 'New scar.' }], equipment: [{ id, content: 'Blue armor.' }],
            core: [{ id, field: forbidden ? 'Species' : 'Combat Profile', content: forbidden ? 'Elf' : 'New stats.' }] };
        const pending = executeLorebookAgentJob({ ...args, provider: { async *dispatch(input) {
            const coreSchema = input.tools.find(tool => tool.function.name === 'commit').function.parameters.properties.core;
            expect(coreSchema.items.properties.field.enum).toEqual(['Combat Profile']);
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify(action) };
        } } });
        if (forbidden) {
            await expect(pending).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
            expect(lore.readEntries([id])[0].renderedCore).toContain('Body: Old look');
        } else {
            await pending;
            expect(lore.readEntries([id])[0].renderedCore).toContain('Body: New scar.');
            expect(lore.readEntries([id])[0].renderedCore).toContain('Worn Equipment: Blue armor.');
            expect(lore.readEntries([id])[0].renderedCore).toContain('Combat Profile: New stats.');
        }
        expect(lore.readEntries([id])[0].renderedCore).toContain('Species: Human');
    });

    test.each([false, true])('a rejected commit leaves lore untouched and gives the retry field feedback (unknown ID: %s)', async unknownId => {
        const { args, id, job } = loreExecutorFixture();
        const bareRecord = { category: 'NPC', label: "Anna's Brother", parentId: 'LOC:0' };
        const update = [{ id, content: 'Her brother arrived unannounced.' }];
        const before = lore.getBook('Scoped NPCs');
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        const dispatchCommit = action => ({ async *dispatch() {
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify(action) };
        } });
        let error;
        try {
            const action = unknownId ? { activate: ['NPC:263'], update } : { record: [bareRecord, bareRecord], update };
            await executeLorebookAgentJob({ ...args, provider: dispatchCommit(action) });
        } catch (rejected) {
            error = rejected;
        }
        const validation = unknownId ? { rule: 'unknown_entry_id', path: 'activate[0]', rejectedId: 'NPC:263' }
            : { rule: 'commit_shape', path: 'record[0]' };
        expect(error).toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION', details: validation,
            message: unknownId ? expect.stringMatching(/^activate\[0\].*NPC:263.*New records activate automatically/)
                : 'record[0] requires nonempty fields or chronicle content.' });
        expect(lore.getBook('Scoped NPCs')).toEqual(before);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
        multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: error.code, message: error.message, validation } });
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        const retry = multihog.claimNextJob({ kinds: ['lorebook-agent'] });
        await executeLorebookAgentJob({ ...args, job: retry, provider: { async *dispatch(input) {
            expect(input.messages[1].content).toContain(error.message);
            const schema = input.tools.find(tool => tool.function.name === 'commit').function.parameters.properties.record.items;
            expect(schema.anyOf).toEqual([{ required: ['fields'] }, { required: ['content'] }]);
            yield* dispatchCommit({ record: [{ category: 'NPC', label: bareRecord.label, fields: { Species: 'Human' } }], update }).dispatch();
        } } });
        const catalog = lore.catalog({ scopeId: chat.chatId });
        expect(catalog.filter(row => row.label === bareRecord.label)).toHaveLength(1);
        expect(lore.readEntries([id])[0].entry.content).toContain(update[0].content);
        expect(multihog.getGenerationRun(job.runId).jobs.find(row => row.id === job.id).status).toBe('succeeded');
        const event = multihog.database.prepare(`SELECT payload_json FROM multihog_lifecycle_events
            WHERE generation_id = ? AND json_extract(payload_json, '$.stage') = 'attempt-retry'`).get(job.runId);
        expect(JSON.parse(event.payload_json)).toEqual({ jobId: job.id, attempt: 1, source: 'lorebook-agent',
            stage: 'attempt-retry', code: 'LOREBOOK_AGENT_INVALID_ACTION', validation });
    });

    test('all parallel read calls receive correctly paired observations before the sole commit', async () => {
        const { args, id } = loreExecutorFixture();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'read-identity', operations: [
            { op: 'setFields', id, fields: { Body: 'Pale eyes.' } },
        ] });
        let round = 0;
        await executeLorebookAgentJob({ ...args, provider: { async *dispatch(input) {
            if (round++ === 0) {
                yield { type: 'tool_call', id: 'read-one', name: 'read_entry', arguments: JSON.stringify({ id }) };
                yield { type: 'tool_call', id: 'read-two', name: 'read_entry', arguments: JSON.stringify({ id }) };
                return;
            }
            expect(input.messages.at(-3).tool_calls.map(call => call.id)).toEqual(['read-one', 'read-two']);
            expect(input.messages.slice(-2).map(message => message.tool_call_id)).toEqual(['read-one', 'read-two']);
            expect(input.messages.slice(-2).map(message => message.content)).toEqual([
                expect.stringContaining('Body: Pale eyes.\n\nOriginal lore.'),
                expect.stringContaining('Body: Pale eyes.\n\nOriginal lore.'),
            ]);
            yield { type: 'tool_call', name: 'commit', arguments: '{}' };
        } } });
        expect(round).toBe(2);
    });

    test.each(['mixed-commit', 'duplicate-call-id', 'oversized-output', 'invalid-search'])('invalid tool round fails without dropping actions or writing: %s', async mode => {
        const { args, id } = loreExecutorFixture();
        const before = lore.getBook('Scoped NPCs');
        await expect(executeLorebookAgentJob({ ...args, provider: { async *dispatch() {
            if (mode === 'oversized-output') { yield { type: 'delta', text: 'X'.repeat(2 * 1024 * 1024 + 1) }; return; }
            if (mode === 'invalid-search') { yield { type: 'tool_call', name: 'grep_lore', arguments: '{"query":42}' }; return; }
            yield { type: 'tool_call', id: 'duplicate', name: mode === 'mixed-commit' ? 'commit' : 'read_entry',
                arguments: mode === 'mixed-commit' ? JSON.stringify({ rewrite: [{ id, content: 'Must not land.' }] }) : JSON.stringify({ id }) };
            yield { type: 'tool_call', id: 'duplicate', name: 'read_entry', arguments: JSON.stringify({ id }) };
        } } })).rejects.toMatchObject({ code: mode === 'oversized-output' ? 'LOREBOOK_AGENT_OUTPUT_LIMIT' : 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.getBook('Scoped NPCs')).toEqual(before);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('Lorebook Agent cannot read a valid compact ID outside its complete scoped catalog', async () => {
        const { args, job } = loreExecutorFixture();
        lore.replaceBook('Private foreign lore', { entries: { 0: { uid: 0, comment: 'Foreign', content: 'Foreign body.' } } },
            { scopeId: 'foreign-scope' });
        const foreignId = lore.catalog({ scopeId: 'foreign-scope' })[0].id;
        let requests = 0;
        await expect(executeLorebookAgentJob({ ...args, provider: { async *dispatch() {
            requests++;
            yield { type: 'tool_call', name: 'read_entry', arguments: JSON.stringify({ id: foreignId }) };
        } } })).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(requests).toBe(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(multihog.getGenerationRun(job.runId).jobs.find(row => row.id === job.id).status).toBe('running');
    });

    test.each(['scope', 'book'])('Lorebook Agent rejects a concurrent %s edit instead of adopting a newer base', async target => {
        const { args, id, job } = loreExecutorFixture();
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        await expect(executeLorebookAgentJob({ ...args, provider: { async *dispatch() {
            if (target === 'scope') {
                const scope = lore.getScopeState(chat.chatId);
                lore.commitEntries({ scopeId: chat.chatId, mutationId: 'concurrent-scope', operations: [],
                    expectedScopeRevision: scope.revision, scopeState: { ...scope.value, pinnedRouterKeys: [id] } });
            } else {
                lore.commitEntries({ scopeId: chat.chatId, mutationId: 'concurrent-body',
                    operations: [{ op: 'replace', id, content: 'Hand edited lore.' }] });
            }
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ rewrite: [{ id, content: 'Stale agent lore.' }] }) };
        } } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.readEntries([id])[0].entry.content).toBe(target === 'book' ? 'Hand edited lore.' : 'Original lore.');
        if (target === 'scope') expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([id]);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
        expect(multihog.getGenerationRun(job.runId).jobs.find(row => row.id === job.id).status).toBe('running');
    });

    test.each([
        '[]', 'null', '{"unsupported":[]}', '{"update":{}}', '{"activate":[42]}',
        '{"deactivate":["NPC:999999"]}', '{"record":[{"category":"NPC","label":"X"}]}',
        '{"rename":[{"id":"NPC:1"}]}', '{"record":[{"category":"NPC","label":"X","content":"Y","keys":[1]}]}',
    ])('Lorebook Agent rejects malformed or unsupported commits without advancing its watermark: %s', async argumentsText => {
        const { args } = loreExecutorFixture();
        const before = lore.getBook('Scoped NPCs');
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        await expect(executeLorebookAgentJob({ ...args, provider: { async *dispatch() {
            yield { type: 'tool_call', name: 'commit', arguments: argumentsText };
        } } })).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.getBook('Scoped NPCs')).toEqual(before);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
    });

    test('runs every scheduled pass and gives Lorebook Agent the complete inactive catalog', async () => {
        const book = lore.replaceBook('Campaign_NPCs', { entries: { 0: {
            uid: 0, key: ['Sera', 'Captain Venn'], comment: 'Sera Venn', content: 'Captain of the watch.',
            extensions: { rpgCategory: 'NPC' },
        } } }, { scopeId: chat.chatId });
        const id = book.data.entries[0].extensions.multihogStableId;
        const archived = lore.replaceBook('Renamable places', { entries: { 0: { uid: 0, key: ['Northern ward'],
            comment: 'Old Ward', content: 'Inactive body must not be included.', extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        const archiveId = archived.data.entries[0].extensions.multihogStableId;
        const seed = lore.replaceBook('Renamed hidden premises', { entries: { 0: { uid: 0, key: ['Sera'],
            comment: 'Hidden seed', content: 'Hidden seed body.', extensions: { rpgCategory: 'WORLD', rpgSkeleton: true } } } }, { scopeId: chat.chatId });
        const seedId = seed.data.entries[0].extensions.multihogStableId;
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerRunEvery', value: 1 },
            { type: 'set', path: 'routerCampaignPrefix', value: 'Campaign' },
        ], 'campaign');
        commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo',
            value: '[TIME]\nCurrent Time: 06:00 AM, Day 1\n[/TIME]' }], 'memo');
        const trackerProfile = multihog.saveGenerationProfile({
            name: 'Tracker', provider: 'openrouter', config: { model: 'tracker/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'tracker-profile',
        });
        const loreProfile = multihog.saveGenerationProfile({
            name: 'Lore', provider: 'openrouter', config: { model: 'lore/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'lore-profile',
        });
        const requests = [];
        const provider = { async *dispatch(request) {
            requests.push(request);
            if (request.tools?.some(tool => tool.function?.name === 'commit')) {
                yield { type: 'tool_call', id: 'commit-1', name: 'commit', arguments: JSON.stringify({ activate: [id] }) };
            } else {
                yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                yield { type: 'done', finishReason: 'stop' };
            }
        } };
        const queued = finalizedTurn({
            'state-tracker': trackerProfile.id,
            'lorebook-agent': loreProfile.id,
        });
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, provider,
            readSecret: (_directories, key) => key === 'api_key_openrouter' ? SECRET : '' });
        await worker.waitForIdle();

        const run = multihog.getGenerationRun(queued.runId);
        for (const kind of ['state-tracker', 'map-updater', 'world-progression', 'map-evolution',
            'lorebook-agent', 'lorebook-cleanup', 'world-progression-recheck']) {
            expect(run.jobs.find(job => job.kind === kind)).toMatchObject({ required: true, status: 'succeeded' });
        }
        expect(run.status).toBe('finalized');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toContain(id);
        const loreRequest = requests.find(request => request.tools?.some(tool => tool.function?.name === 'commit'));
        const prompt = loreRequest.messages.map(message => message.content).join('\n');
        expect(prompt).toContain(`### [NEWLY ACTIVATED] Sera Venn\nID: ${id}`);
        expect(prompt).toContain(`${archiveId} | Old Ward | Northern ward`);
        expect(prompt).not.toContain('Inactive body must not be included.');
        expect(prompt).not.toContain('Hidden seed');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).not.toContain(seedId);
        expect(lore.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([]);
        expect(loreRequest.profile.config.model).toBe('lore/model');
        const trackerRequest = requests.find(request => request.messages.some(message =>
            String(message.content).includes('OUTPUT ONLY CHANGED SECTIONS')));
        expect(trackerRequest.profile.config.model).toBe('tracker/model');
    });

    test.each([false, true])('departure Evolution uses immutable map identity and atomically consumes it (already fired: %s)', async alreadyFired => {
        lore.replaceBook('Renamed atlas', { entries: { 0: { uid: 0, comment: 'Renamed Ward', key: ['Renamed Ward'],
            extensions: { rpgCategory: 'LOC' }, content: '[MAP]\n' + JSON.stringify({ version: 3,
                site: 'Renamed Ward', kind: 'SETTLEMENT', areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN',
                    geometry: ['Quiet.'], connections: [] }], assets: [] }) + '\n[/MAP]' } } }, { scopeId: chat.chatId });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo', value: '[TIME]\n06:00 AM, Day 2\n[/TIME]' }], 'exit-time');
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [
            { type: 'set', path: 'mapEvolutionTickScope', value: 'active' },
            { type: 'set', path: 'mapEvolutionLastSiteId', value: id },
            { type: 'set', path: 'mapEvolutionLastFiredBySite',
                value: { [id]: alreadyFired ? '06:00 AM, Day 2' : '05:59 AM, Day 2' } },
        ], 'exit-clock');
        const { job } = claimLoreCompletion('map-evolution');
        const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        const args = { repository: multihog, chats, lore, job, directories, readSecret: () => SECRET,
            provider: { async *dispatch() { yield { type: 'delta', text: 'invalid' }; } } };
        if (!alreadyFired) {
            await expect(executeMapEvolutionJob(args)).rejects.toMatchObject({ code: 'MAP_EVOLUTION_INVALID_RESPONSE' });
            expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(before);
        }
        const captures = [];
        args.provider = { async *dispatch(request) {
            captures.push(request); yield { type: 'delta', text: '{"noop":true}' };
        } };
        await executeMapEvolutionJob(args);
        const after = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value;
        expect(after.mapEvolutionLastSiteId).toBe('');
        expect(captures).toHaveLength(alreadyFired ? 0 : 1);
        if (!alreadyFired) {
            expect(captures[0].messages[1].content).toContain('SITE EXIT RESTOCK / DECAY');
            expect(captures[0].messages[1].content).toContain('Renamed Ward');
            expect(multihog.getGenerationRun(job.runId).jobs.find(row => row.id === job.id).output.sites)
                .toEqual([expect.objectContaining({ entryId: id, trigger: 'site_exit', changed: false })]);
        }
        expect(after.mapEvolutionLastFiredBySite[id]).toBe('06:00 AM, Day 2');
    });

    test.each([0, 2000])('automatic Evolution respects a distinct per-site due time %i', async due => {
        lore.replaceBook('Scheduled ward', { entries: { 0: { comment: 'Old Ward', extensions: { rpgCategory: 'LOC' },
            content: '[MAP]\n' + JSON.stringify({ version: 3, site: 'Old Ward', kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', connections: [] }], assets: [] }) + '\n[/MAP]' } } }, { scopeId: chat.chatId });
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        commit('tracker', [{ type: 'set', path: 'currentMemo', value: '[TIME]\nCurrent Time: 12:30 AM, Day 1\n[/TIME]' }], 'scheduled-time');
        commit('scheduler', [{ type: 'set', path: 'mapEvolutionNextDueBySite', value: { [id]: due } }], 'scheduled-due');
        const { job } = claimLoreCompletion('map-evolution'), calls = [];
        await executeMapEvolutionJob({ repository: multihog, chats, lore, job, directories, readSecret: () => SECRET,
            provider: { async *dispatch(input) { calls.push(input); yield { type: 'delta', text: '{"noop":true}' }; } } });
        const scheduler = multihog.getComponent('campaign', chat.chatId, 'scheduler').value;
        expect(calls).toHaveLength(due <= 30 ? 1 : 0);
        expect(scheduler.mapEvolutionNextDueBySite).toEqual(due <= 30 ? {} : { [id]: due });
        if (due <= 30) expect(scheduler.mapEvolutionLastFiredBySite[id]).toBe('12:30 AM, Day 1');
        else expect(scheduler.mapEvolutionLastFiredBySite || {}).toEqual({});
    });

    test('multi-site Evolution prepares all sites before atomically committing their maps and clocks', async () => {
        for (const [index, site] of ['Old Ward', 'River Ward'].entries()) {
            lore.replaceBook(`Atlas ${index}`, { entries: { 0: { uid: 0, comment: site, key: [site],
                content: `[CORE]\n${site}\n[/CORE]\n[MAP]\n${JSON.stringify({ version: 3, site, kind: 'SETTLEMENT',
                    areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', geometry: ['Empty square.'], connections: [] }], assets: [] })}\n[/MAP]`,
                extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        }
        commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo', value: '[TIME]\n06:00 AM, Day 2\n[/TIME]' }], 'evo-time');
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [{ type: 'set', path: 'mapEvolutionLastFiredBySite',
            value: Object.fromEntries(lore.catalog({ scopeId: chat.chatId }).map(row => [row.id, '06:00 AM, Day 1'])) }], 'evo-clocks');
        commit('scheduler', [{ type: 'set', path: 'mapEvolutionNextDueBySite',
            value: Object.fromEntries(lore.catalog({ scopeId: chat.chatId }).map(row => [row.id, 0])) }], 'evo-due-times');
        const { job } = claimLoreCompletion('map-evolution');
        // A failed multi-site pass must not consume even one intended due time.
        const before = [lore.getBook('Atlas 0'), lore.getBook('Atlas 1')];
        const scheduler = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
        const mapState = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP);
        let calls = 0;
        const provider = { async *dispatch() {
            calls++;
            expect(lore.getBook('Atlas 0')).toEqual(before[0]);
            expect(lore.getBook('Atlas 1')).toEqual(before[1]);
            expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
            yield { type: 'delta', text: calls >= 2 ? 'Invalid second map response' : JSON.stringify({
                operation_id: 'evolution-first', operations: [{ op: 'SET_AREA', area_id: 'square',
                    geometry_append: ['A ration notice.'], evidence: 'EVOLVED', cause: 'New restrictions.' }] }) };
        } };
        const args = { repository: multihog, chats, lore, job, directories,
            readSecret: () => SECRET, provider };
        await expect(executeMapEvolutionJob(args)).rejects.toMatchObject({ code: 'MAP_EVOLUTION_INVALID_RESPONSE' });
        expect(calls).toBe(4);
        expect(lore.getBook('Atlas 0')).toEqual(before[0]); expect(lore.getBook('Atlas 1')).toEqual(before[1]);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER)).toEqual(scheduler);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP)).toEqual(mapState);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        args.provider = { async *dispatch() { yield { type: 'delta', text: JSON.stringify({
            operation_id: 'evolution-success', operations: [{ op: 'SET_AREA', area_id: 'square',
                geometry_append: ['A ration notice.'], evidence: 'EVOLVED', cause: 'New restrictions.' }] }) }; } };
        await executeMapEvolutionJob(args);
        expect(multihog.getGenerationRun(job.runId).jobs.find(item => item.id === job.id).status).toBe('succeeded');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        for (const row of lore.catalog({ scopeId: chat.chatId })) {
            expect(JSON.stringify(lore.getMap(row.id).document)).toContain('A ration notice.');
        }
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value.mapEvolutionLastFiredBySite)
            .toEqual(Object.fromEntries(lore.catalog({ scopeId: chat.chatId }).map(row => [row.id, '06:00 AM, Day 2'])));
        expect(multihog.getComponent('campaign', chat.chatId, 'scheduler').value.mapEvolutionNextDueBySite).toEqual({});
    });

    test('persists a due World report and a due off-screen map evolution', async () => {
        lore.replaceBook('Campaign_Locations', { entries: { 0: {
            uid: 0, key: ['Old Ward'], comment: 'Old Ward', extensions: { rpgCategory: 'LOC' },
            content: `[CORE]\nThe old northern ward is watched by a tired militia.\n[/CORE]\n[MAP]\n${JSON.stringify({
                version: 3, site: 'Old Ward', kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Old Square', knowledge: 'KNOWN',
                    geometry: ['An empty rain barrel.'], connections: [] }],
                assets: [],
            }, null, 2)}\n[/MAP]`,
        } } }, { scopeId: chat.chatId });
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerCampaignPrefix', value: 'Campaign' },
            { type: 'set', path: 'routerRunEvery', value: 99 },
            { type: 'set', path: 'worldProgressionEnabled', value: true },
            { type: 'set', path: 'worldProgressionIntervalHours', value: 12 },
        ], 'campaign-due');
        commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo',
            value: '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]' }], 'memo-due');
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [{ type: 'set', path: 'worldProgressionLastFiredPeriodLabel',
            value: '06:00 AM, Day 1' }], 'wp-due');
        commit(MULTIHOG_COMPONENTS.MAP, [{ type: 'set', path: 'mapEvolutionLastFiredBySite',
            value: Object.fromEntries(lore.catalog({ scopeId: chat.chatId }).map(row => [row.id, '06:00 AM, Day 1'])) }], 'evolution-due');
        const requests = [];
        const provider = { async *dispatch(request) {
            requests.push(request);
            const prompt = request.messages.map(message => message.content).join('\n');
            if (prompt.includes('## DESIGNATED LOCATIONS')) {
                yield { type: 'delta', text: 'The ward militia has begun rationing lamp oil as patrols lengthen.' };
            } else if (prompt.includes('EVOLVE THIS MAP')) {
                yield { type: 'delta', text: JSON.stringify({ operation_id: 'evo-old-ward-day2', operations: [{
                    op: 'SET_AREA', area_id: 'square', geometry_append: ['A militia ration notice hangs by the well.'],
                    evidence: 'EVOLVED', cause: 'The militia began rationing lamp oil.',
                }] }) };
            } else {
                yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
            }
            yield { type: 'done', finishReason: 'stop' };
        } };
        const queued = finalizedTurn();
        await new GenerationCoordinator(multihog, { chats, lore, directories, provider,
            readSecret: (_directories, key) => key === 'api_key_openrouter' ? SECRET : '' }).waitForIdle();

        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'world-progression')).toMatchObject({
            status: 'succeeded', output: expect.objectContaining({ changed: true }),
        });
        expect(run.jobs.find(job => job.kind === 'map-evolution')).toMatchObject({
            status: 'succeeded', output: expect.objectContaining({ changed: true }),
        });
        expect(lore.catalog({ scopeId: chat.chatId }).some(row => row.category === 'WORLD')).toBe(true);
        const location = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Old Ward');
        const map = lore.getMap(location.id).document;
        expect(map.areas[0].geometry).toContain('A militia ration notice hangs by the well.');
        expect(requests.some(request => request.messages.some(message => String(message.content).includes('EVOLVE THIS MAP')))).toBe(true);
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeImageJob } from '../src/multihog/image-job-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('atomic server-owned scene-art handoff', () => {
    let directories, app, chats, lore, repository, chat, profile, location, turn = 0;
    beforeEach(() => {
        turn = 0;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-art-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); repository = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'narrator', name: 'Scene', messages: [], mutationId: 'create' });
        app.commitDocument({ type: 'native-settings', key: 'current', expectedRevision: 0, mutationId: 'native', value: {
            main_api: 'openai', oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'native/art', openai_model: 'wrong/model' },
        } });
        profile = repository.saveGenerationProfile({ name: 'Narrator combat', provider: 'openrouter', config: { model: 'combat/narrator' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        configure({ enabled: true, enablePortraits: true, locationImages: true, portraitAutoGenerateSceneView: true, portraitConnectionSource: 'default' });
        location = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'location', operations: [
            { op: 'create', book: 'Renamed mixed records', category: 'LOC', label: 'City :: Ward', content: 'The riverside ward.', keys: ['Ward'] },
        ] }).created[0].id;
    });
    afterEach(() => { repository?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function configure(values) {
        const current = repository.getStoredComponent('global', 'current', 'global-config');
        repository.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: current.revision,
            mutationId: `config-${current.revision}`, operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
    }
    function pendingBarrier(sceneLocation = 'City :: Ward') {
        const n = ++turn; chat = chats.getChat(chat.chatId);
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: `queue-${n}`, profileId: profile.id, userMessage: { is_user: true, name: 'Player', mes: 'Continue.' } });
        new GenerationCoordinator(repository).runOnce();
        const narrator = repository.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: `reply-${n}`, payload: { is_user: false, name: 'Narrator', mes: `The neighborhood is quiet. (Location: ${sceneLocation})` } });
        // Exercise the actual final owning transaction; other agent behavior has its own integration suites.
        repository.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ? AND kind <> 'world-progression-recheck'").run(queued.runId);
        const job = repository.claimNextJob({ kinds: ['world-progression-recheck'] });
        return { queued, request: { jobId: job.id, leaseToken: job.leaseToken, output: { skipped: true } } };
    }
    function finishBarrier(sceneLocation) { const fixture = pendingBarrier(sceneLocation); return repository.completeJob(fixture.request); }
    function jobs() { return repository.images.list({ chatId: chat.chatId }); }
    function finishImage() {
        let job = repository.images.claim();
        job = repository.images.checkpointPrompt({ jobId: job.id, leaseToken: job.leaseToken, prompt: 'A rainy riverside ward.' });
        return repository.images.complete({ jobId: job.id, leaseToken: job.leaseToken,
            image: { content: Buffer.from([1, 2, 3]), contentType: 'image/png', model: 'flux' } });
    }
    test('the satisfied barrier atomically queues a frozen non-blocking prompt/image job and UUID cadence', () => {
        const run = finishBarrier();
        expect(run.status).toBe('finalized'); expect(repository.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(jobs()).toHaveLength(1);
        const job = repository.images.claim();
        expect(job.request.promptRequest.profile.config.model).toBe('native/art');
        expect(job.request.promptRequest.messages[1].content).toContain('The riverside ward.');
        expect(job.request.target.subjectId).toMatch(/^[0-9a-f-]{36}$/);
        const subject = repository.database.prepare('SELECT source_key FROM multihog_visual_subjects WHERE id = ?').get(job.request.target.subjectId);
        expect(subject.source_key).toBe(location);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').value.sceneArtCadence)
            .toEqual({ subjectId: job.request.target.subjectId, messageId: run.assistantMessageId });
        expect(jobs()[0].request).not.toHaveProperty('promptRequest');
    });
    test('missing image credentials skip the scene prompt and fail once while leaving the turn ready', async () => {
        finishBarrier();
        const job = repository.images.claim();
        let promptCalls = 0, imageCalls = 0;
        const failed = await executeImageJob({ repository, job, directories, readSecret: () => '',
            provider: { async *dispatch() { promptCalls++; } },
            fetchImpl: async () => { imageCalls++; }, signal: new AbortController().signal });
        expect({ promptCalls, imageCalls }).toEqual({ promptCalls: 0, imageCalls: 0 });
        expect(failed).toMatchObject({ status: 'failed', attempts: 1, retryable: true, error: { code: 'IMAGE_SECRET_REQUIRED' } });
        expect(repository.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(repository.images.claim({ now: Date.now() + 40_000 })).toBeNull();
        const retry = repository.images.control({ jobId: failed.id, expectedRevision: failed.revision, action: 'retry', mutationId: 'retry-missing-key' });
        expect(retry.job.status).toBe('queued');
    });
    test('failure before commit rolls back job, subject allocation, cadence and finalization together; retry creates one job', () => {
        const fixture = pendingBarrier();
        repository.testHooks.beforeCommit = () => { throw new Error('Injected'); };
        expect(() => repository.completeJob(fixture.request)).toThrow('Injected'); delete repository.testHooks.beforeCommit;
        expect(jobs()).toEqual([]); expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        expect(repository.getGenerationRun(fixture.queued.runId).status).toBe('streaming');
        repository.completeJob(fixture.request); repository.completeJob(fixture.request);
        expect(jobs()).toHaveLength(1);
    });
    test('missing connection and ambiguous location fail only scene scheduling, without allocating subjects or advancing cadence', () => {
        configure({ portraitConnectionSource: 'profile', portraitConnectionProfileId: 'missing' });
        expect(finishBarrier().status).toBe('finalized');
        expect(jobs()[0]).toMatchObject({ status: 'failed', retryable: false });
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        configure({ portraitConnectionSource: 'default' });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'ambiguous', operations: [
            { op: 'create', book: 'Duplicate labels', category: 'LOC', label: 'City :: Ward', content: 'Another ward.', keys: [] },
        ] });
        expect(finishBarrier().status).toBe('finalized');
        expect(jobs().find(job => job.error.code === 'AMBIGUOUS_LOCATION')).toBeDefined();
    });
    test('same-location reload/next turns do not enqueue duplicates, and every-N counts committed outputs using message watermarks', () => {
        configure({ portraitRealtimeTriggerMode: 'every_n_outputs', portraitRealtimeEveryNOutputs: 2 });
        finishBarrier(); finishImage();
        repository.close(); repository = new MultihogRepository(directories.root);
        finishBarrier(); expect(jobs()).toHaveLength(1);
        finishBarrier(); expect(jobs()).toHaveLength(2);
    });
    test('once-per-place scene art preserves a previous location image when the player returns', () => {
        configure({ portraitRealtimeTriggerMode: 'location_enter' });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'harbor', operations: [
            { op: 'create', book: 'Renamed mixed records', category: 'LOC', label: 'City :: Harbor', content: 'The busy harbor.', keys: ['Harbor'] },
        ] });
        finishBarrier(); finishImage();
        finishBarrier('City :: Harbor'); finishImage();
        finishBarrier();
        expect(jobs()).toHaveLength(2);
        configure({ portraitRealtimeTriggerMode: 'location_change' });
        finishBarrier();
        expect(jobs()).toHaveLength(3);
    });
    test('the prompt is acknowledged durably before image fetch and reused after restart/lease reclaim', async () => {
        finishBarrier(); let job = repository.images.claim();
        job = repository.images.checkpointPrompt({ jobId: job.id, leaseToken: job.leaseToken, prompt: 'A frozen riverside image prompt.' });
        repository.close(); repository = new MultihogRepository(directories.root);
        const reclaimAt = Date.now() + 300_000;
        expect(repository.images.claim({ now: reclaimAt })).toBeNull();
        job = repository.images.claim({ now: reclaimAt + 1000 });
        let modelCalls = 0, imageCalls = 0;
        await executeImageJob({ repository, job, directories, readSecret: () => 'test-key', signal: new AbortController().signal,
            provider: { async *dispatch() { modelCalls++; throw new Error('Must not regenerate checkpointed prompt'); } },
            fetchImpl: async () => { imageCalls++; return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } }); } });
        expect(modelCalls).toBe(0); expect(imageCalls).toBe(1);
        expect(jobs()[0]).toMatchObject({ status: 'succeeded', output: { applied: true } });
    });
    test('the image lane runs the server prompt provider and never sends reasoning text as the image prompt', async () => {
        finishBarrier(); const job = repository.images.claim(); let captured;
        await executeImageJob({ repository, job, directories, readSecret: () => 'test-key', signal: new AbortController().signal,
            provider: { async *dispatch(request) { captured = request; yield { type: 'reasoning', text: 'Private reasoning' }; yield { type: 'delta', text: 'A quiet riverside ward.' }; yield { type: 'done' }; } },
            fetchImpl: async url => { expect(String(url)).not.toContain('Private'); return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } }); } });
        expect(captured.profile.config.model).toBe('native/art'); expect(captured.messages[1].content).toContain('The riverside ward.');
        expect(captured.policy).toMatchObject({ macroExpansion: 'literal', outputCleanup: 'none' });
        expect(jobs()[0]).toMatchObject({ status: 'succeeded', output: { applied: true } });
    });
    test('disabled scene art never allocates cadence, subjects or image jobs', () => {
        configure({ portraitAutoGenerateSceneView: false });
        expect(finishBarrier().status).toBe('finalized');
        expect(jobs()).toEqual([]);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
    });
    test('explicit waiver of the last failed job also queues scene art exactly once', () => {
        const fixture = pendingBarrier();
        repository.database.prepare("UPDATE multihog_generation_jobs SET status = 'failed' WHERE id = ?").run(fixture.request.jobId);
        repository.database.prepare("UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?").run(fixture.queued.runId);
        const run = repository.getGenerationRun(fixture.queued.runId);
        const request = { runId: run.id, jobIds: [fixture.request.jobId], inputRevisions: run.inputRevisions,
            expectedRevision: chats.getChat(chat.chatId).revision, mutationId: 'waive' };
        expect(repository.waiveFailedJobs(request).run.status).toBe('finalized');
        repository.waiveFailedJobs(request);
        expect(jobs()).toHaveLength(1);
    });
    test('lease renewal fences stale workers without advancing the job revision', () => {
        finishBarrier(); const job = repository.images.claim();
        expect(() => repository.images.renewLease({ jobId: job.id, leaseToken: 'foreign' }))
            .toThrow(expect.objectContaining({ code: 'IMAGE_LEASE_CONFLICT' }));
        const renewed = repository.images.renewLease({ jobId: job.id, leaseToken: job.leaseToken });
        expect(renewed.leaseExpiresAt).toBeGreaterThan(Date.now());
        expect(jobs()[0].revision).toBe(job.revision);
        repository.images.control({ jobId: job.id, expectedRevision: job.revision, mutationId: 'cancel', action: 'abort' });
        expect(() => repository.images.renewLease({ jobId: job.id, leaseToken: job.leaseToken }))
            .toThrow(expect.objectContaining({ code: 'IMAGE_LEASE_CONFLICT' }));
    });
    test('changed source rejects prompt acknowledgement before an image request', async () => {
        finishBarrier(); const job = repository.images.claim();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'change-source', operations: [{ op: 'replace', id: location, content: 'An edited ward.' }] });
        let imageCalls = 0;
        await executeImageJob({ repository, job, directories, readSecret: () => 'test-key', signal: new AbortController().signal,
            provider: { async *dispatch() { yield { type: 'delta', text: 'A quiet ward.' }; yield { type: 'done' }; } },
            fetchImpl: async () => { imageCalls++; throw new Error('Must not fetch a stale target'); } });
        expect(imageCalls).toBe(0);
        expect(jobs()[0].error.code).toBe('IMAGE_TARGET_CONFLICT');
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').value.visualReferences).toBeUndefined();
    });
    test('preset capture preserves native model selection and rejects traversal before queueing', () => {
        const directory = path.join(directories.root, 'OpenAI Settings'); fs.mkdirSync(directory);
        // Fixture creation, not application persistence.
        fs.writeFileSync(path.join(directory, 'Art.json'), JSON.stringify({ temperature: 0.25, openrouter_model: 'not-the-connection-model' }));
        configure({ portraitCompletionPresetId: 'Art' }); finishBarrier();
        const job = repository.images.claim();
        expect(job.request.promptRequest.profile.config.model).toBe('native/art');
        expect(job.request.promptRequest.profile.config.temperature).toBe(0.25);
        repository.images.control({ jobId: job.id, expectedRevision: job.revision, mutationId: 'cancel-art', action: 'abort' });
        configure({ portraitCompletionPresetId: '../Art' }); finishBarrier();
        expect(jobs().some(job => job.status === 'failed' && job.retryable === false)).toBe(true);
    });
    test('corruption replay restores the acknowledged scene handoff, frozen prompt and cadence together', async () => {
        const fixture = pendingBarrier();
        await maintainRecoveryBases(chats);
        repository.testHooks.afterCommit = () => { throw new Error('Interrupted acknowledgement'); };
        expect(() => repository.completeJob(fixture.request)).toThrow('Interrupted acknowledgement');
        delete repository.testHooks.afterCommit;
        const queued = jobs()[0]; // Seals interrupted recovery bookkeeping before acknowledging this read.
        const job = repository.images.claim();
        repository.images.checkpointPrompt({ jobId: job.id, leaseToken: job.leaseToken, prompt: 'A durably frozen ward.' });
        const cadence = repository.getStoredComponent('campaign', chat.chatId, 'visual').value.sceneArtCadence;
        repository.close(); repository = null; chats.close(); chats = null; lore.close(); lore = null; app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'Corrupt disposable fixture');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); repository = new MultihogRepository(directories.root);
        expect(jobs()).toHaveLength(1); expect(jobs()[0].id).toBe(queued.id);
        expect(repository.database.prepare('SELECT request_json FROM multihog_image_jobs WHERE id = ?').get(queued.id).request_json).toContain('A durably frozen ward.');
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').value.sceneArtCadence).toEqual(cadence);
        expect(repository.getGenerationRun(fixture.queued.runId).status).toBe('finalized');
        expect(repository.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});

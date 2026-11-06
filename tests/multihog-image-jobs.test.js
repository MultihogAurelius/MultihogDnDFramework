import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { ImageJobRepository } from '../src/multihog/image-jobs.js';
import { generatePollinationsImage } from '../src/multihog/image-service.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';

describe('durable non-blocking image jobs', () => {
    let directories, app, chats, multihog, chat, coordinator, subject, lore;
    const image = { content: Buffer.from([1, 2, 3]), contentType: 'image/png', model: 'flux' };
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-jobs-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Images', mutationId: 'create' });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Captain' } }] });
        subject = chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'player' }, mutationId: 'image-subject' }).subject;
    });
    afterEach(() => {
        coordinator?.stop(); coordinator = null;
        multihog?.close(); chats?.close(); lore?.close(); app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });
    function queue(overrides = {}) {
        return multihog.images.queue({ chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedVisualRevision: 0, target: { subjectId: subject.id, subjectChecksum: subject.checksum },
            prompt: 'A private portrait description', model: 'flux', allowFallback: false,
            mutationId: 'image-queue', ...overrides });
    }
    function finish(job, overrides = {}) {
        return multihog.images.complete({ jobId: job.id, leaseToken: job.leaseToken, image, ...overrides });
    }
    test('retired display-name targets cannot queue a job or change campaign state', () => {
        expect(() => queue({ target: { field: 'customPortraits', key: 'Sera' } }))
            .toThrow(expect.objectContaining({ code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED', status: 410 }));
        expect(multihog.images.list({ chatId: chat.chatId })).toEqual([]);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('an already persisted legacy target retains its completed bytes but cannot apply by name', () => {
        const queued = queue({ target: null });
        const row = multihog.database.prepare('SELECT request_json FROM multihog_image_jobs WHERE id = ?').get(queued.jobId);
        const request = JSON.parse(row.request_json);
        request.target = { field: 'customPortraits', key: 'Sera' };
        request.targetBase = { present: false, value: null };
        multihog.database.prepare('UPDATE multihog_image_jobs SET request_json = ? WHERE id = ?').run(JSON.stringify(request), queued.jobId);
        const result = finish(multihog.images.claim());
        expect(result).toMatchObject({ status: 'failed', error: { code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED' }, output: { applied: false } });
        expect(Buffer.from(multihog.images.media(result.output.checksum).content)).toEqual(image.content);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('queues idempotently, enforces revisions, and records no barrier', () => {
        const queued = queue();
        expect(queue()).toEqual(queued);
        expect(multihog.images.get(queued.jobId)).toMatchObject({ status: 'queued', chatId: chat.chatId });
        expect(() => queue({ expectedChatRevision: 90, mutationId: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => queue({ mutationId: 'changed', expectedVisualRevision: 90 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).jobs).toEqual([]);
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_image_jobs').get().n).toBe(1);
    });
    test('an old UUID-target job with name-keyed base semantics cannot apply its bytes', () => {
        const queued = queue();
        const row = multihog.database.prepare('SELECT request_json FROM multihog_image_jobs WHERE id = ?').get(queued.jobId);
        const request = JSON.parse(row.request_json);
        delete request.referenceSchema;
        request.target.field = 'customPortraits';
        request.target.key = 'sera';
        multihog.database.prepare('UPDATE multihog_image_jobs SET request_json = ? WHERE id = ?').run(JSON.stringify(request), queued.jobId);
        const result = finish(multihog.images.claim());
        expect(result).toMatchObject({ status: 'failed', error: { code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED' }, output: { applied: false } });
        expect(Buffer.from(multihog.images.media(result.output.checksum).content)).toEqual(image.content);
        expect(multihog.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('a committed player rename changes only generated display views, not image identity or visual revision', () => {
        queue(); const result = finish(multihog.images.claim());
        const stored = multihog.getStoredComponent('campaign', chat.chatId, 'visual');
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
            mutationId: 'rename-player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Serena', bio: 'Captain' } }] });
        expect(multihog.getStoredComponent('campaign', chat.chatId, 'visual')).toEqual(stored);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits).toEqual({ serena: result.output.reference });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.visualReferencesBySubjectId[subject.id])
            .toMatchObject({ subjectId: subject.id, label: 'Serena', reference: result.output.reference });
    });
    test('completion atomically stores media, applies the original target and emits its revision', () => {
        queue(); const job = multihog.images.claim();
        const result = finish(job);
        expect(result).toMatchObject({ status: 'succeeded', output: { applied: true, bytes: 3 } });
        const visual = multihog.getComponent('campaign', chat.chatId, 'visual');
        expect(visual.value.customPortraits.sera).toBe(result.output.reference);
        expect(multihog.getStoredComponent('campaign', chat.chatId, 'visual').value)
            .toEqual({ visualReferences: { [subject.id]: result.output.reference } });
        expect(Buffer.from(multihog.images.media(result.output.checksum).content)).toEqual(image.content);
        expect(finish(job)).toEqual(result);
        const event = multihog.listEvents({ chatId: chat.chatId }).find(e => e.type === 'campaign:changed' && e.componentRevisions.visual);
        expect(event).toMatchObject({ chatId: chat.chatId, componentRevisions: { visual: 1 } });
    });
    test('preserves unrelated visual edits, but never overwrites a changed target', () => {
        queue(); const job = multihog.images.claim();
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'visual', expectedRevision: 0,
            mutationId: 'hand-edit', operations: [{ type: 'set', path: 'sceneArtCadence', value: { subjectId: subject.id, messageId: 'other-message' } }] });
        const result = finish(job);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits)
            .toEqual({ sera: result.output.reference });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.sceneArtCadence.messageId).toBe('other-message');
        queue({ expectedVisualRevision: 2, mutationId: 'image-two' }); const next = multihog.images.claim();
        multihog.commitVisualReference({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 2,
            mutationId: 'replace-target', target: { subjectId: subject.id, subjectChecksum: subject.checksum },
            reference: 'https://example.invalid/chosen.png' });
        expect(finish(next)).toMatchObject({ status: 'failed', error: { code: 'IMAGE_TARGET_CONFLICT' }, output: { applied: false } });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits.sera).toBe('https://example.invalid/chosen.png');
    });
    test('preview jobs never mutate visual state and identical bytes deduplicate', () => {
        queue({ target: null }); const a = finish(multihog.images.claim());
        queue({ target: null, mutationId: 'preview-two' }); const b = finish(multihog.images.claim());
        expect(a.output.reference).toBe(b.output.reference);
        expect(multihog.images.status().mediaBytes).toBe(3);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('changing the owning swipe leaves the late image available but unapplied', () => {
        const first = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'swipe-message', operations: [{ type: 'message.append', payload: {
                name: 'Narrator', mes: 'A', swipe_id: 0, swipes: ['A', 'B'],
            } }] });
        chat = { ...chat, revision: first.revision, loadToken: first.loadToken };
        queue(); const job = multihog.images.claim();
        const message = chats.getChat(chat.chatId).messages[0];
        chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision, loadToken: first.loadToken,
            mutationId: 'swipe-b', operations: [{ type: 'message.replace', messageId: message.message_id,
                payload: { ...message, mes: 'B', swipe_id: 1, swipes: ['A', 'B'] } }] });
        expect(finish(job)).toMatchObject({ status: 'failed', error: { code: 'IMAGE_TARGET_CONFLICT' }, output: { applied: false } });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('deleted chats cannot receive a late generated image', () => {
        queue(); const job = multihog.images.claim();
        chats.deleteChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'delete' });
        expect(finish(job)).toMatchObject({ status: 'failed', error: { code: 'IMAGE_CHAT_DELETED' } });
        expect(multihog.database.prepare("SELECT 1 FROM multihog_components WHERE scope_id = ? AND component_name = 'visual'").get(chat.chatId)).toBeUndefined();
        expect(multihog.database.prepare("SELECT 1 FROM multihog_components WHERE scope_id = ? AND component_name = 'tracker'").get(chat.chatId)).toBeDefined();
    });
    test('a verified base plus redo recovers both acknowledged image bytes and its campaign reference', async () => {
        await maintainRecoveryBases(chats);
        const queued = queue(), job = multihog.images.claim();
        multihog.testHooks.afterCommit = () => { throw new Error('commit marker interrupted'); };
        expect(() => finish(job)).toThrow('commit marker interrupted');
        multihog.testHooks.afterCommit = null;
        // This successful read must seal the interrupted bookkeeping before acknowledgement.
        const result = multihog.images.get(queued.jobId);
        multihog.close(); multihog = null;
        chats.close(); chats = null;
        lore.close(); lore = null;
        app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable database');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(multihog.images.get(result.id).status).toBe('succeeded');
        expect(Buffer.from(multihog.images.media(result.output.checksum).content)).toEqual(image.content);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits.sera).toBe(result.output.reference);
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
    test('a failure before commit rolls back media, visual state and job promotion together', () => {
        queue(); const job = multihog.images.claim();
        multihog.testHooks.beforeCommit = () => { throw new Error('injected'); };
        expect(() => finish(job)).toThrow('injected');
        multihog.testHooks.beforeCommit = null;
        expect(multihog.images.get(job.id).status).toBe('running');
        expect(multihog.images.status().mediaBytes).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        expect(finish(job).status).toBe('succeeded');
    });
    test('restart reclaims a lease and a stale worker cannot finish it', () => {
        queue(); const first = multihog.images.claim({ leaseMs: -1 });
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.images.claim()).toBeNull();
        const next = multihog.images.claim({ now: Date.now() + 2000 });
        expect(next.id).toBe(first.id);
        expect(next.attempts).toBe(2);
        expect(() => finish(first)).toThrow(expect.objectContaining({ code: 'IMAGE_LEASE_CONFLICT' }));
        expect(finish(next).status).toBe('succeeded');
    });
    test('four failed attempts terminate, retry and abort are revisioned and idempotent', () => {
        queue(); let now = Date.now();
        for (let n = 0; n < 4; n++) {
            const job = multihog.images.claim({ now });
            finish(job, { image: null, error: { code: 'IMAGE_TIMEOUT', message: 'Timeout' } });
            now += 40_000;
        }
        const failed = multihog.images.list({ chatId: chat.chatId })[0];
        expect(failed).toMatchObject({ status: 'failed', attempts: 4 });
        const request = { jobId: failed.id, expectedRevision: failed.revision, mutationId: 'retry', action: 'retry' };
        const retry = multihog.images.control(request);
        expect(multihog.images.control(request)).toEqual(retry);
        expect(() => multihog.images.control({ ...request, mutationId: 'stale-abort', action: 'abort' }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const running = multihog.images.claim();
        const cancelled = multihog.images.control({ jobId: running.id, expectedRevision: running.revision,
            mutationId: 'abort', action: 'abort' });
        expect(cancelled.job.status).toBe('cancelled');
        expect(() => finish(running)).toThrow(expect.objectContaining({ code: 'IMAGE_LEASE_CONFLICT' }));
    });
    test('the image lane does not occupy the utility/model lane and never receives browser credentials', async () => {
        let release, started;
        const waiting = new Promise(resolve => { started = resolve; });
        queue();
        const profile = multihog.saveGenerationProfile({ id: 'utility', name: 'Utility', provider: 'openai',
            config: { model: 'test' }, secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        multihog.queueUtilityRun({ callerId: 'test', purpose: 'test', scope: 'global', profileId: profile.id,
            expectedProfileRevision: 1, messages: [{ role: 'user', content: 'Go' }], mutationId: 'utility' });
        let utilityRan = false;
        coordinator = new GenerationCoordinator(multihog, { chats, directories, readSecret: () => 'server-secret',
            provider: { async *dispatch() { utilityRan = true; yield { type: 'delta', text: 'done' }; } },
            imageFetch: async (url, options) => {
                expect(String(url)).not.toContain('server-secret');
                expect(options.headers.Authorization).toBe('Bearer server-secret');
                started(); await new Promise(resolve => { release = resolve; });
                return new Response(image.content, { headers: { 'content-type': image.contentType } });
            } });
        coordinator.runOnce(); await waiting;
        await Promise.resolve();
        expect(utilityRan).toBe(true);
        expect(coordinator.imageInFlight.size).toBe(1);
        release(); await coordinator.waitForIdle();
        expect(multihog.images.list({ chatId: chat.chatId })[0].status).toBe('succeeded');
        expect(JSON.stringify(multihog.images.list({ chatId: chat.chatId }))).not.toContain('server-secret');
    });
    test.each(['secret authority', 'provider'])('%s exceptions are redacted at the image service boundary', async source => {
        const fixtureSecret = 'image-fixture-secret';
        const fail = () => { throw new Error(`Rejected credential: ${fixtureSecret}`); };
        const input = { directories, prompt: 'A fixture portrait.', allowFallback: false,
            readSecret: source === 'secret authority' ? fail : () => fixtureSecret, fetchImpl: fail };
        await expect(generatePollinationsImage(input)).rejects.toMatchObject({
            code: source === 'secret authority' ? 'IMAGE_SECRET_UNAVAILABLE' : 'IMAGE_GENERATION_FAILED',
        });
        await generatePollinationsImage(input).catch(error => {
            expect(error.stack).not.toContain(fixtureSecret);
            expect(JSON.stringify(error)).not.toContain(fixtureSecret);
        });
    });

    test('a secret authority error cannot escape the persisted image job', async () => {
        queue();
        coordinator = new GenerationCoordinator(multihog, { chats, directories,
            readSecret: () => { throw new Error('secret-value'); }, imageFetch: async () => { throw new Error('secret-value'); } });
        coordinator.runOnce(); await coordinator.waitForIdle();
        const job = multihog.images.list({ chatId: chat.chatId })[0];
        expect(job.status).toBe('waiting_retry');
        expect(JSON.stringify(job)).not.toContain('secret-value');
    });
    test('a portrait with no provider key fails once without writing media or visual state', async () => {
        queue();
        coordinator = new GenerationCoordinator(multihog, { chats, directories, readSecret: () => '',
            imageFetch: async () => { throw new Error('The provider must not be called.'); } });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.images.list({ chatId: chat.chatId })[0]).toMatchObject({
            status: 'failed', attempts: 1, retryable: true, error: { code: 'IMAGE_SECRET_REQUIRED' },
        });
        expect(multihog.images.status().mediaBytes).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('bounded queues, job history, media quota and checksum verification fail closed', () => {
        for (let n = 0; n < 32; n++) queue({ mutationId: `queue-${n}`, target: null });
        expect(() => queue({ mutationId: 'overflow' })).toThrow(expect.objectContaining({ code: 'IMAGE_QUEUE_FULL' }));
        for (const job of multihog.images.list({ chatId: chat.chatId })) multihog.images.control({ jobId: job.id,
            expectedRevision: job.revision, mutationId: `abort-${job.id}`, action: 'abort' });
        for (let n = 0; n < 135; n++) {
            queue({ mutationId: `history-${n}`, target: null }); finish(multihog.images.claim());
        }
        expect(multihog.images.list({ chatId: chat.chatId })).toHaveLength(128);
        expect(multihog.images.status().mediaLimitBytes).toBe(512 * 1024 * 1024);
        const result = multihog.images.list({ chatId: chat.chatId })[0];
        multihog.database.prepare('UPDATE multihog_image_media SET content = ? WHERE checksum = ?').run(Buffer.from('bad'), result.output.checksum);
        expect(() => multihog.images.media(result.output.checksum)).toThrow(expect.objectContaining({ code: 'IMAGE_CORRUPT' }));
        multihog.assertHealthy();
    });
    test('the media quota rejects new bytes without destroying existing images or applying a reference', () => {
        multihog.images = new ImageJobRepository(multihog, { mediaLimitBytes: 2 });
        queue(); const job = multihog.images.claim();
        expect(finish(job)).toMatchObject({ status: 'failed', error: { code: 'IMAGE_MEDIA_LIMIT' } });
        expect(multihog.images.status().mediaBytes).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
});

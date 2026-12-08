import crypto from 'node:crypto';
import { commitGenerationMutation } from './generation-transaction.js';
import { MultihogRevisionConflictError, MultihogStateError } from './errors.js';
import { recordLifecycleEvent } from './lifecycle-events.js';
import { POLLINATIONS_IMAGE_MAX_BYTES } from './image-service.js';
import { isSelectedVariantForChat, recordComponentEffect } from './variant-effects.js';
import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';
import { readVisualSubject } from './visual-subjects.js';
import { decodeImageImport, storeManagedMedia } from './managed-media.js';
import { applyVisualReference, validateVisualReferences, visualReferenceBase } from './visual-references.js';
import { prepareCurrentSceneArt, prepareSceneArt } from './scene-art.js';

const ACTIVE_LIMIT = 32;
const HISTORY_LIMIT = 128;
const HISTORY_AGE = 7 * 24 * 60 * 60 * 1000;
const MEDIA_LIMIT = 512 * 1024 * 1024;
const RETRY_DELAYS = [1000, 5000, 30_000];
export const IMAGE_LEASE_MS = 4 * 60 * 1000;
const json = value => JSON.stringify(value);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function publicRow(row, includeInput = false) {
    const input = JSON.parse(row.request_json);
    return { id: row.id, chatId: row.chat_id, request: includeInput ? input
        : { source: input.source || 'pollinations', model: input.model, allowFallback: input.allowFallback, target: input.target }, status: row.status,
        revision: row.revision, attempts: row.attempt_count, nextAttemptAt: row.next_attempt_at,
        output: row.output_json ? JSON.parse(row.output_json) : null,
        error: row.error_json ? JSON.parse(row.error_json) : null, retryable: !input.schedulingError,
        createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at };
}

function invalid(message, code = 'INVALID_IMAGE_REQUEST', status = 400) {
    throw new MultihogStateError(message, code, status);
}

/** Non-blocking image jobs use the unified writer/redo chain, never a turn barrier. */
export class ImageJobRepository {
    constructor(repository, { mediaLimitBytes = MEDIA_LIMIT } = {}) {
        if (!Number.isSafeInteger(mediaLimitBytes) || mediaLimitBytes < 1 || mediaLimitBytes > MEDIA_LIMIT) throw new TypeError('Invalid image media limit.');
        this.repository = repository; this.database = repository.database; this.mediaLimitBytes = mediaLimitBytes;
    }

    #acknowledgedRead() {
        const recovery = getRegisteredRecoveryLog(this.repository.userRoot);
        if (!recovery) invalid('Image recovery storage is unavailable.', 'RECOVERY_UNAVAILABLE', 503);
        // A lost commit-marker fsync may leave SQLite ahead of redo. Seal the
        // ledger before a status/media read can acknowledge that successful job.
        recovery.reconcileCommittedLedger(this.database);
    }

    #mutate(mutationId, request, apply) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200) {
            invalid('A mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this.repository, { mutationId, request, apply });
    }

    #row(id) {
        const row = this.database.prepare('SELECT * FROM multihog_image_jobs WHERE id = ?').get(String(id || ''));
        if (!row) invalid('Image job not found.', 'IMAGE_JOB_NOT_FOUND', 404);
        return row;
    }

    get(id) { this.#acknowledgedRead(); return publicRow(this.#row(id)); }

    importMedia({ dataUrl, mutationId }) {
        const image = decodeImageImport(dataUrl);
        return this.#mutate(mutationId, { action: 'media.import', checksum: hash(image.content), contentType: image.contentType },
            () => storeManagedMedia(this.database, image, { limit: this.mediaLimitBytes }));
    }

    list({ chatId = null, limit = 128 } = {}) {
        this.#acknowledgedRead();
        return this.database.prepare(`SELECT * FROM multihog_image_jobs WHERE chat_id IS ?
            ORDER BY created_at DESC, id DESC LIMIT ?`).all(chatId, Math.min(128, Math.max(1, Number(limit) || 128)))
            .map(row => publicRow(row));
    }

    queue({ chatId = null, expectedChatRevision = null, expectedVisualRevision = null,
        source = 'pollinations', prompt, model = 'flux', allowFallback = true, target = null, imageType, mutationId }) {
        if (!['pollinations', 'native'].includes(source)) invalid('Invalid image generator source.');
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20_000) invalid('An image prompt of at most 20,000 characters is required.');
        if (source === 'pollinations' && (typeof model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(model))) invalid('Invalid image model.');
        if (source === 'native' && model !== undefined && model !== null && (typeof model !== 'string' || model.length > 160)) invalid('Invalid image model.');
        if (typeof allowFallback !== 'boolean') invalid('allowFallback must be boolean.');
        if (imageType !== undefined && !['portrait', 'location'].includes(imageType)) invalid('Invalid image type.');
        if (chatId !== null && (typeof chatId !== 'string' || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1)) {
            invalid('Campaign image jobs require chatId and expectedChatRevision.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const boundSubject = target?.subjectId !== undefined;
        if (target && !boundSubject) invalid('Display-name image targets are retired. Inspect an immutable subject first.', 'IMMUTABLE_IMAGE_TARGET_REQUIRED', 410);
        if (boundSubject && (!chatId || Object.keys(target).some(key => !['subjectId', 'subjectChecksum'].includes(key))
            || typeof target.subjectId !== 'string' || !/^[0-9a-f-]{36}$/i.test(target.subjectId)
            || typeof target.subjectChecksum !== 'string' || !/^[0-9a-f]{64}$/.test(target.subjectChecksum))) invalid('Invalid immutable image subject.');
        if (target && (!chatId
            || !Number.isSafeInteger(expectedVisualRevision) || expectedVisualRevision < 0)) invalid('Invalid campaign image target.');
        const request = { chatId, expectedChatRevision, expectedVisualRevision, source, prompt, model: source === 'native' ? String(model || '') : model, allowFallback,
            target: target ? { subjectId: target.subjectId, subjectChecksum: target.subjectChecksum } : null,
            ...(source === 'native' && !target && imageType !== undefined ? { imageType } : {}) };
        return this.#mutate(mutationId, { action: 'image.queue', ...request }, () => {
            if (chatId) {
                const chat = this.database.prepare('SELECT revision, deleted_at FROM chats WHERE id = ?').get(chatId);
                if (!chat || chat.deleted_at !== null) invalid('Chat not found.', 'CHAT_NOT_FOUND', 404);
                if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
            }
            if (target) {
                if (boundSubject) {
                    const subject = readVisualSubject(this.database, chatId, target.subjectId);
                    if (subject.checksum !== target.subjectChecksum) invalid('The visual subject changed after inspection.', 'IMAGE_SUBJECT_CONFLICT', 409);
                    if (source === 'native') request.imageType = subject.field === 'customLocationImages' ? 'location' : 'portrait';
                }
                const visual = this.repository.getStoredComponent('campaign', chatId, 'visual');
                if (visual.revision !== expectedVisualRevision) throw new MultihogRevisionConflictError(expectedVisualRevision, visual.revision);
                const map = visual.value.visualReferences || {};
                if (['customPortraits', 'customLocationImages'].some(field => Object.keys(visual.value[field] || {}).length)) {
                    invalid('Stored visual references require verified conversion.', 'VISUAL_REFERENCE_CONVERSION_REQUIRED', 503);
                }
                validateVisualReferences(this.database, chatId, map);
                request.referenceSchema = 2;
                request.targetBase = visualReferenceBase(map, request.target.subjectId);
                request.variantId = this.database.prepare(`SELECT s.variant_id FROM chat_messages m
                    JOIN multihog_variant_selection s ON s.message_id = m.message_id
                    WHERE m.chat_id = ? ORDER BY m.ordinal DESC LIMIT 1`).get(chatId)?.variant_id || null;
            }
            const pending = this.database.prepare(`SELECT count(*) AS n FROM multihog_image_jobs
                WHERE status IN ('queued', 'running', 'waiting_retry')`).get().n;
            if (pending >= ACTIVE_LIMIT) invalid('The image queue is full (32 pending jobs).', 'IMAGE_QUEUE_FULL', 429);
            const id = crypto.randomUUID(), now = Date.now();
            this.database.prepare(`INSERT INTO multihog_image_jobs(id, chat_id, request_json, status,
                mutation_id, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?)`).run(id, chatId, json(request), mutationId, now, now);
            this.#event(id, 'image:queued', mutationId);
            this.#prune(now);
            return { jobId: id, revision: 1, status: 'queued', required: false };
        });
    }

    /** Internal handoff under the owning generation transaction; scheduling is never a turn barrier. */
    queueSceneWithinTransaction(run, applyCadence, now = Date.now()) {
        if (!this.database.isTransaction) throw new Error('Scene-art handoff requires an owning transaction.');
        this.database.exec('SAVEPOINT scene_art_handoff');
        try {
            const prepared = prepareSceneArt(this.repository, run);
            if (!prepared) { this.database.exec('RELEASE scene_art_handoff'); return null; }
            if (this.database.prepare("SELECT count(*) n FROM multihog_image_jobs WHERE status IN ('queued', 'running', 'waiting_retry')").get().n >= ACTIVE_LIMIT) invalid('The image queue is full.', 'IMAGE_QUEUE_FULL', 429);
            const source = prepared.request.source || 'pollinations';
            if (!['pollinations', 'native'].includes(source)) invalid('Invalid image generator source.');
            if (source === 'pollinations' && (typeof prepared.request.model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(prepared.request.model))) invalid('Invalid image model.');
            const id = crypto.randomUUID();
            this.database.prepare(`INSERT INTO multihog_image_jobs(id, chat_id, request_json, status, mutation_id, created_at, updated_at)
                VALUES (?, ?, ?, 'queued', ?, ?, ?)`).run(id, run.chatId, json(prepared.request), `scene-art:${run.id}`, now, now);
            applyCadence(prepared);
            this.#event(id, 'image:queued', `scene-art:${run.id}`);
            this.#prune(now);
            this.database.exec('RELEASE scene_art_handoff');
            return { jobId: id, required: false };
        } catch (error) {
            this.database.exec('ROLLBACK TO scene_art_handoff');
            this.database.exec('RELEASE scene_art_handoff');
            if (error.code === 'COMPONENT_CORRUPT' || error.code === 'ERR_SQLITE_ERROR') throw error;
            const id = crypto.randomUUID();
            const code = error instanceof MultihogStateError ? error.code : 'SCENE_ART_CONFIGURATION_INVALID';
            this.database.prepare(`INSERT INTO multihog_image_jobs(id, chat_id, request_json, status, error_json, mutation_id, created_at, updated_at, completed_at)
                VALUES (?, ?, ?, 'failed', ?, ?, ?, ?, ?)`).run(id, run.chatId,
                json({ automatic: true, generationId: run.id, schedulingError: true, target: null }),
                json({ code, message: 'Scene art could not be scheduled. Check its location and connection settings before the next turn.' }),
                `scene-art:${run.id}`, now, now, now);
            this.#event(id, 'image:failed', `scene-art:${run.id}`);
            this.#prune(now);
            return { jobId: id, required: false, failed: true };
        }
    }

    /** Explicitly queue scene art for the campaign's current committed location when Real-Time Mode is enabled. */
    queueCurrentScene({ chatId, expectedChatRevision, mutationId }) {
        if (typeof chatId !== 'string' || !chatId.trim() || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1) {
            invalid('Current scene art requires chatId and expectedChatRevision.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return this.#mutate(mutationId, { action: 'image.scene.trigger', chatId, expectedChatRevision }, () => {
            const chat = this.database.prepare('SELECT revision, deleted_at FROM chats WHERE id = ?').get(chatId);
            if (!chat || chat.deleted_at !== null) invalid('Chat not found.', 'CHAT_NOT_FOUND', 404);
            if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
            const prepared = prepareCurrentSceneArt(this.repository, { chatId });
            if (!prepared) return { queued: false, reason: 'not_needed' };
            const pending = this.database.prepare(`SELECT count(*) AS n FROM multihog_image_jobs
                WHERE status IN ('queued', 'running', 'waiting_retry')`).get().n;
            if (pending >= ACTIVE_LIMIT) invalid('The image queue is full (32 pending jobs).', 'IMAGE_QUEUE_FULL', 429);
            const source = prepared.request.source || 'pollinations';
            if (!['pollinations', 'native'].includes(source)) invalid('Invalid image generator source.');
            if (source === 'pollinations' && (typeof prepared.request.model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(prepared.request.model))) {
                invalid('Invalid image model.');
            }
            const id = crypto.randomUUID(), now = Date.now();
            this.database.prepare(`INSERT INTO multihog_image_jobs(id, chat_id, request_json, status,
                mutation_id, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?)`).run(id, chatId, json(prepared.request), mutationId, now, now);
            const visual = this.repository.getStoredComponent('campaign', chatId, 'visual');
            const nextVisual = { ...visual.value, sceneArtCadence: prepared.cadence };
            const payload = json(nextVisual), revision = visual.revision + 1;
            this.database.prepare(`INSERT INTO multihog_components VALUES ('campaign', ?, 'visual', ?, ?, ?, ?, ?)
                ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET revision = excluded.revision,
                payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id,
                updated_at = excluded.updated_at`).run(chatId, revision, payload, hash(payload), `scene-art-cadence:${id}`, now);
            this.#event(id, 'image:queued', mutationId, { visual: revision });
            this.#prune(now);
            return { queued: true, jobId: id, revision: 1, status: 'queued', required: false };
        });
    }

    renewLease({ jobId, leaseToken }) {
        return this.#mutate(`image-lease:${crypto.randomUUID()}`, { action: 'image.renew', jobId, leaseToken }, () => {
            const row = this.#row(jobId), now = Date.now();
            if (row.status !== 'running' || row.lease_token !== leaseToken || row.lease_expires_at <= now) invalid('The image lease changed.', 'IMAGE_LEASE_CONFLICT', 409);
            const leaseExpiresAt = now + IMAGE_LEASE_MS;
            this.database.prepare('UPDATE multihog_image_jobs SET lease_expires_at = ? WHERE id = ?').run(leaseExpiresAt, jobId);
            return { jobId, leaseExpiresAt };
        });
    }

    checkpointPrompt({ jobId, leaseToken, prompt }) {
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 20_000) invalid('Invalid generated image prompt.');
        return this.#mutate(`image-prompt:${jobId}:${leaseToken}`, { action: 'image.prompt', jobId, leaseToken, prompt }, () => {
            const row = this.#row(jobId), now = Date.now();
            if (row.status !== 'running' || row.lease_token !== leaseToken || row.lease_expires_at <= now) invalid('The image lease changed.', 'IMAGE_LEASE_CONFLICT', 409);
            const request = JSON.parse(row.request_json);
            if (!request.automatic || !request.promptRequest || request.prompt) invalid('The prompt phase is not pending.');
            const subject = readVisualSubject(this.database, row.chat_id, request.target.subjectId);
            const visual = this.repository.getStoredComponent('campaign', row.chat_id, 'visual');
            if (subject.checksum !== request.target.subjectChecksum
                || (request.variantId && !isSelectedVariantForChat(this.database, request.variantId, row.chat_id))
                || json(visualReferenceBase(visual.value.visualReferences || {}, subject.id)) !== json(request.targetBase)) invalid('The original image target changed.', 'IMAGE_TARGET_CONFLICT', 409);
            request.prompt = prompt;
            this.database.prepare('UPDATE multihog_image_jobs SET request_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(json(request), now, jobId);
            return { ...publicRow(this.#row(jobId), true), leaseToken };
        });
    }

    #event(id, type, mutationId, componentRevisions = {}) {
        const row = this.#row(id);
        const chat = row.chat_id ? this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(row.chat_id) : null;
        recordLifecycleEvent(this.database, { type, chatId: row.chat_id, chatRevision: chat?.revision ?? null,
            componentRevisions, mutationId, payload: { jobId: id, revision: row.revision, status: row.status, required: false } });
    }

    claim({ now = Date.now(), leaseMs = IMAGE_LEASE_MS } = {}) {
        const ready = this.database.prepare(`SELECT id FROM multihog_image_jobs WHERE
            status = 'queued' OR (status = 'waiting_retry' AND next_attempt_at <= ?)
            OR (status = 'running' AND lease_expires_at <= ?) LIMIT 1`).get(now, now);
        if (!ready) return null;
        return this.#mutate(`image-claim:${crypto.randomUUID()}`, { action: 'image.claim', now }, () => {
            for (const row of this.database.prepare(`SELECT * FROM multihog_image_jobs
                WHERE status = 'running' AND lease_expires_at <= ?`).all(now)) {
                this.#failure(row, { code: 'IMAGE_LEASE_EXPIRED', message: 'The image worker was interrupted.' }, now);
            }
            const row = this.database.prepare(`SELECT * FROM multihog_image_jobs WHERE status = 'queued'
                OR (status = 'waiting_retry' AND next_attempt_at <= ?) ORDER BY created_at, id LIMIT 1`).get(now);
            if (!row) return null;
            const token = crypto.randomUUID();
            this.database.prepare(`UPDATE multihog_image_jobs SET status = 'running', revision = revision + 1,
                attempt_count = attempt_count + 1, lease_token = ?, lease_expires_at = ?, next_attempt_at = NULL,
                updated_at = ? WHERE id = ?`).run(token, now + leaseMs, now, row.id);
            return { ...publicRow(this.#row(row.id), true), leaseToken: token };
        });
    }

    #failure(row, error, now, retry = true) {
        const again = retry && row.attempt_count < 4;
        this.database.prepare(`UPDATE multihog_image_jobs SET status = ?, revision = revision + 1,
            error_json = ?, lease_token = NULL, lease_expires_at = NULL, next_attempt_at = ?,
            updated_at = ?, completed_at = ? WHERE id = ?`).run(again ? 'waiting_retry' : 'failed', json(error),
            again ? now + (RETRY_DELAYS[Math.max(0, row.attempt_count - 1)] || 30_000) : null,
            now, again ? null : now, row.id);
        this.#event(row.id, 'image:failed', `image-failed:${row.id}:${row.revision}`);
    }

    complete({ jobId, leaseToken, image = null, error = null }) {
        const now = Date.now();
        const result = this.#mutate(`image-complete:${jobId}:${leaseToken}`,
            { action: 'image.complete', jobId, leaseToken, checksum: image ? hash(image.content) : null, error }, () => {
                const row = this.#row(jobId);
                if (row.status !== 'running' || row.lease_token !== leaseToken || row.lease_expires_at <= now) {
                    invalid('The image worker no longer owns this job.', 'IMAGE_LEASE_CONFLICT', 409);
                }
                if (error) {
                    this.#failure(row, error, now, !['IMAGE_SECRET_REQUIRED', 'IMAGE_SOURCE_UNCONFIGURED'].includes(error.code));
                    return { jobId };
                }
                if (!image?.content?.length || image.content.length > POLLINATIONS_IMAGE_MAX_BYTES
                    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.contentType)) invalid('Invalid generated image.');
                let media;
                try { media = storeManagedMedia(this.database, image, { limit: this.mediaLimitBytes, now }); }
                catch (error) {
                    if (!['IMAGE_MEDIA_LIMIT', 'IMAGE_TYPE_CONFLICT'].includes(error.code)) throw error;
                    this.#failure(row, { code: error.code, message: error.message }, now, false);
                    return { jobId };
                }
                const output = { ...media, model: image.model, applied: false };
                const request = JSON.parse(row.request_json);
                let componentRevisions = {};
                if (row.chat_id) {
                    const chat = this.database.prepare('SELECT deleted_at FROM chats WHERE id = ?').get(row.chat_id);
                    if (!chat || chat.deleted_at !== null) {
                        this.#failure(row, { code: 'IMAGE_CHAT_DELETED', message: 'The original chat was deleted; the image was not applied.' }, now, false);
                        return { jobId };
                    }
                }
                if (request.target) {
                    const target = request.target;
                    if (!target.subjectId || request.referenceSchema !== 2) {
                        this.database.prepare('UPDATE multihog_image_jobs SET output_json = ? WHERE id = ?').run(json(output), jobId);
                        this.#failure(row, { code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED', message: 'The retired display-name target cannot receive this image; it remains available for review.' }, now, false);
                        return { jobId };
                    }
                    if (target.subjectId) {
                        let subject;
                        try { subject = readVisualSubject(this.database, row.chat_id, target.subjectId); } catch {
                            this.database.prepare('UPDATE multihog_image_jobs SET output_json = ? WHERE id = ?').run(json(output), jobId);
                            this.#failure(row, { code: 'IMAGE_SUBJECT_CONFLICT', message: 'The original visual subject is unavailable; the image remains available for review.' }, now, false);
                            return { jobId };
                        }
                        if (subject.checksum !== target.subjectChecksum) {
                            this.database.prepare('UPDATE multihog_image_jobs SET output_json = ? WHERE id = ?').run(json(output), jobId);
                            this.#failure(row, { code: 'IMAGE_SUBJECT_CONFLICT', message: 'The original visual source changed; the image remains available for review.' }, now, false);
                            return { jobId };
                        }
                    }
                    const visual = this.repository.getStoredComponent('campaign', row.chat_id, 'visual');
                    const map = visual.value.visualReferences || {};
                    if (['customPortraits', 'customLocationImages'].some(field => Object.keys(visual.value[field] || {}).length)) {
                        invalid('Stored visual references require verified conversion.', 'VISUAL_REFERENCE_CONVERSION_REQUIRED', 503);
                    }
                    validateVisualReferences(this.database, row.chat_id, map);
                    const base = visualReferenceBase(map, target.subjectId);
                    if (json(base) !== json(request.targetBase)
                        || (request.variantId && !isSelectedVariantForChat(this.database, request.variantId, row.chat_id))) {
                        this.database.prepare('UPDATE multihog_image_jobs SET output_json = ? WHERE id = ?').run(json(output), jobId);
                        this.#failure(row, { code: 'IMAGE_TARGET_CONFLICT', message: 'The original image target changed; the generated image remains available for review.' }, now, false);
                        return { jobId };
                    }
                    const references = applyVisualReference(this.database, row.chat_id, map, target, output.reference);
                    const value = { ...visual.value, visualReferences: references };
                    for (const field of ['customPortraits', 'customLocationImages', 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId']) delete value[field];
                    recordComponentEffect(this.database, { variantId: request.variantId, chatId: row.chat_id,
                        component: 'visual', before: visual.value, after: value, paths: [`visualReferences.${target.subjectId}`], now });
                    const payload = json(value), revision = visual.revision + 1;
                    this.database.prepare(`INSERT INTO multihog_components VALUES ('campaign', ?, 'visual', ?, ?, ?, ?, ?)
                        ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET revision = excluded.revision,
                        payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id,
                        updated_at = excluded.updated_at`).run(row.chat_id, revision, payload, hash(payload), `image-apply:${jobId}`, now);
                    output.applied = true;
                    componentRevisions = { visual: revision };
                    this.#event(jobId, 'campaign:changed', `image-apply:${jobId}`, componentRevisions);
                }
                this.database.prepare(`UPDATE multihog_image_jobs SET status = 'succeeded', revision = revision + 1,
                    output_json = ?, error_json = NULL, lease_token = NULL, lease_expires_at = NULL,
                    updated_at = ?, completed_at = ? WHERE id = ?`).run(json(output), now, now, jobId);
                this.#event(jobId, 'image:finalized', `image-complete:${jobId}:${leaseToken}`, componentRevisions);
                this.#prune(now);
                return { jobId };
            });
        return this.get(result.jobId);
    }

    control({ jobId, expectedRevision, mutationId, action }) {
        if (!['abort', 'retry'].includes(action)) invalid('Invalid image job action.');
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) invalid('expectedRevision is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        if (action === 'retry' && JSON.parse(this.#row(jobId).request_json).schedulingError) invalid('Correct scene-art settings before scheduling a new turn.', 'SCENE_ART_RESCHEDULE_REQUIRED', 409);
        return this.#mutate(mutationId, { action: `image.${action}`, jobId, expectedRevision }, () => {
            const row = this.#row(jobId);
            if (row.revision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, row.revision);
            if (action === 'retry' && row.status !== 'failed') invalid('Only failed image jobs can be retried.', 'IMAGE_RETRY_CONFLICT', 409);
            if (action === 'abort' && ['succeeded', 'failed', 'cancelled'].includes(row.status)) return { job: publicRow(row), aborted: false };
            const status = action === 'retry' ? 'queued' : 'cancelled', now = Date.now();
            this.database.prepare(`UPDATE multihog_image_jobs SET status = ?, revision = revision + 1,
                attempt_count = CASE WHEN ? = 'queued' THEN 0 ELSE attempt_count END,
                lease_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL, error_json = NULL,
                updated_at = ?, completed_at = ? WHERE id = ?`).run(status, status, now, status === 'cancelled' ? now : null, jobId);
            this.#event(jobId, action === 'retry' ? 'image:queued' : 'image:failed', mutationId);
            this.#prune(now);
            return { job: publicRow(this.#row(jobId)), aborted: action === 'abort' };
        });
    }

    media(checksum) {
        this.#acknowledgedRead();
        if (!/^[a-f0-9]{64}$/.test(String(checksum))) invalid('Image not found.', 'IMAGE_NOT_FOUND', 404);
        const row = this.database.prepare('SELECT content_type, content FROM multihog_image_media WHERE checksum = ?').get(checksum);
        if (!row) invalid('Image not found.', 'IMAGE_NOT_FOUND', 404);
        if (hash(row.content) !== checksum) invalid('Managed image checksum verification failed.', 'IMAGE_CORRUPT', 503);
        return row;
    }

    #prune(now) {
        this.database.prepare(`DELETE FROM multihog_image_jobs WHERE status IN ('succeeded', 'failed', 'cancelled')
            AND completed_at < ?`).run(now - HISTORY_AGE);
        this.database.prepare(`DELETE FROM multihog_image_jobs WHERE id IN (SELECT id FROM multihog_image_jobs
            WHERE status IN ('succeeded', 'failed', 'cancelled') ORDER BY completed_at DESC, id DESC LIMIT -1 OFFSET ?)`)
            .run(HISTORY_LIMIT);
        // Image bytes are authoritative, not expendable cache files. Never guess
        // whether an exported/custom configuration still references an image.
        // A hard user quota bounds storage without deleting referenced media.
    }

    status() {
        return { jobs: this.database.prepare('SELECT status, count(*) AS count FROM multihog_image_jobs GROUP BY status').all(),
            subjectCount: this.database.prepare('SELECT count(*) AS count FROM multihog_visual_subjects').get().count,
            subjectIdentityBytes: this.database.prepare(`SELECT coalesce(sum(length(CAST(id AS BLOB)) + length(CAST(chat_id AS BLOB))
                + length(CAST(source_kind AS BLOB)) + length(CAST(source_key AS BLOB)) + 8), 0) AS bytes FROM multihog_visual_subjects`).get().bytes,
            jobBytes: this.database.prepare(`SELECT coalesce(sum(length(request_json) + coalesce(length(output_json), 0)
                + coalesce(length(error_json), 0)), 0) AS bytes FROM multihog_image_jobs`).get().bytes,
            mediaBytes: this.database.prepare('SELECT coalesce(sum(length(content)), 0) AS bytes FROM multihog_image_media').get().bytes,
            mediaLimitBytes: this.mediaLimitBytes, pendingLimit: ACTIVE_LIMIT, historyLimit: HISTORY_LIMIT };
    }
}

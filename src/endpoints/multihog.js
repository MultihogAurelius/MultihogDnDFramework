import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import express from 'express';

import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { MultihogStateError } from '../multihog/errors.js';
import { companionRunStatus } from '../multihog/companion-run.js';
import { getLorebookRepository } from '../lorebooks/registry.js';
import { abortImageGeneration, abortUtilityGeneration, getMultihogRepository, getMultihogStatus } from '../multihog/registry.js';

export const router = express.Router();

function repositoryFor(request) {
    return getMultihogRepository(request.user.directories.root);
}

function sendError(response, error) {
    const status = error instanceof MultihogStateError ? error.status : Number(error?.status || 500);
    if (status >= 500) console.error('[Multihog]', error);
    response.status(status).json({
        error: error.message,
        code: error.code || 'MULTIHOG_ERROR',
        details: error.details,
    });
}

router.get('/status', (request, response) => {
    response.json(getMultihogStatus(request.user.directories.root));
});

router.post('/bootstrap', (request, response) => {
    try {
        response.json(repositoryFor(request).bootstrap(String(request.body?.chatId || '')));
    } catch (error) {
        sendError(response, error);
    }
});

router.post('/tracker/clear', (request, response) => {
    try { response.json(repositoryFor(request).clearTracker(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/world/history/inspect', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(repositoryFor(request).inspectWorldHistory(request.body || {},
        getLorebookRepository(request.user.directories.root, request.user.directories.worlds))); }
    catch (error) { sendError(response, error); }
});

router.post('/world/history/purge', (request, response) => {
    try { response.json(repositoryFor(request).purgeWorldHistory(request.body || {},
        getLorebookRepository(request.user.directories.root, request.user.directories.worlds))); }
    catch (error) { sendError(response, error); }
});

router.post('/evolution/sandbox/commit', (request, response) => {
    try {
        response.json(repositoryFor(request).commitEvolutionSandbox(request.body || {},
            getLorebookRepository(request.user.directories.root, request.user.directories.worlds)));
    } catch (error) { sendError(response, error); }
});

router.post('/evolution/history/list', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(repositoryFor(request).listEvolutionHistory(String(request.body?.chatId || ''))); }
    catch (error) { sendError(response, error); }
});

for (const action of ['undo', 'redo', 'clear']) router.post(`/evolution/history/${action}`, (request, response) => {
    try { response.json(repositoryFor(request).changeEvolutionHistory({ ...request.body, action },
        getLorebookRepository(request.user.directories.root, request.user.directories.worlds))); }
    catch (error) { sendError(response, error); }
});

router.post('/tracker/history/list', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(repositoryFor(request).listTrackerHistory(String(request.body?.chatId || ''))); }
    catch (error) { sendError(response, error); }
});

for (const action of ['undo', 'redo', 'clear']) router.post(`/tracker/history/${action}`, (request, response) => {
    try {
        const result = repositoryFor(request).changeTrackerHistory({ ...request.body, action });
        let projection = null;
        if (result.loreChanged) {
            const lorebooks = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
            lorebooks.reconcileProjections();
            projection = lorebooks.getStatus();
        }
        response.json({ ...result, projection });
    } catch (error) { sendError(response, error); }
});

router.post('/configuration/reset', (request, response) => {
    try { response.json(repositoryFor(request).resetConfiguration(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/game-systems/approve', (request, response) => {
    try { response.json(repositoryFor(request).approveGameSystem(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/game-systems/commit', (request, response) => {
    try { response.json(repositoryFor(request).manageGameSystem(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/control-room/commit', (request, response) => {
    try { response.json(repositoryFor(request).commitControlRoom(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/global/commit', (request, response) => {
    try {
        response.json(repositoryFor(request).commitComponent({
            scope: 'global',
            scopeId: 'current',
            component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            expectedRevision: request.body?.expectedRevision,
            mutationId: request.body?.mutationId,
            operations: request.body?.operations,
        }));
    } catch (error) {
        sendError(response, error);
    }
});

router.post('/campaign/commit', (request, response) => {
    try {
        response.json(repositoryFor(request).commitComponent({
            scope: 'campaign',
            scopeId: String(request.body?.chatId || ''),
            component: String(request.body?.component || ''),
            expectedRevision: request.body?.expectedRevision,
            mutationId: request.body?.mutationId,
            operations: request.body?.operations,
        }));
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/events', (request, response) => {
    try {
        response.set('Cache-Control', 'no-store').json(repositoryFor(request).eventFeed({
            chatId: request.query.chatId ? String(request.query.chatId) : null,
            after: Number(request.query.after || 0),
            limit: Number(request.query.limit || 100),
        }));
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/jobs/status', (request, response) => {
    try {
        response.json(repositoryFor(request).getJobsStatus({
            chatId: request.query.chatId ? String(request.query.chatId) : null,
        }));
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/profiles', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json({ profiles: repositoryFor(request).listGenerationProfiles() }); }
    catch (error) { sendError(response, error); }
});

router.post('/profiles/save', (request, response) => {
    try { response.json(repositoryFor(request).saveGenerationProfile(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/profiles/delete', (request, response) => {
    try { response.json(repositoryFor(request).deleteGenerationProfile(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/utility/start', (request, response) => {
    try {
        const result = repositoryFor(request).queueUtilityRun(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.get('/companion/active', (request, response) => {
    try {
        response.set('Cache-Control', 'no-store');
        response.json({ run: companionRunStatus(repositoryFor(request).getActiveCompanionRun(String(request.query.chatId || ''))) });
    } catch (error) { sendError(response, error); }
});

router.get('/utility/:runId', (request, response) => {
    try {
        response.set('Cache-Control', 'no-store');
        response.set('ETag', false);
        response.json(companionRunStatus(repositoryFor(request).getUtilityRun(String(request.params.runId || ''))));
    } catch (error) { sendError(response, error); }
});

router.post('/utility/:runId/abort', (request, response) => {
    try {
        response.json(abortUtilityGeneration(
            request.user.directories.root,
            String(request.params.runId || ''),
            request.body?.mutationId,
        ));
    } catch (error) { sendError(response, error); }
});

router.post('/utility/:runId/retry', (request, response) => {
    try {
        response.json(repositoryFor(request).retryUtilityRun({
            runId: String(request.params.runId || ''),
            mutationId: request.body?.mutationId,
        }));
    } catch (error) { sendError(response, error); }
});

router.post('/media/store', (request, response) => {
    try {
        const match = String(request.body?.dataUrl || '').match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return response.status(400).json({ error: 'A base64 PNG, JPEG, WebP, or GIF image is required.' });
        const content = Buffer.from(match[2], 'base64');
        if (!content.length || content.length > 8 * 1024 * 1024) {
            return response.status(413).json({ error: 'Managed map backgrounds are limited to 8 MB.' });
        }
        const hash = crypto.createHash('sha256').update(content).digest('hex');
        const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
        const filename = `multihog-map-${hash}.${extension}`;
        const destination = path.join(request.user.directories.files, filename);
        if (!fs.existsSync(destination)) fs.writeFileSync(destination, content, { flag: 'wx' });
        return response.json({ checksum: hash, reference: `/user/files/${filename}`, bytes: content.length });
    } catch (error) { return sendError(response, error); }
});

router.post('/images/start', (request, response) => {
    try {
        response.status(202).json(repositoryFor(request).images.queue(request.body || {}));
    } catch (error) { sendError(response, error); }
});

router.get('/images/status', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(repositoryFor(request).images.status()); }
    catch (error) { sendError(response, error); }
});

router.post('/images/list', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json({ jobs: repositoryFor(request).images.list(request.body || {}) }); }
    catch (error) { sendError(response, error); }
});

router.get('/images/media/:checksum', (request, response) => {
    try {
        const image = repositoryFor(request).images.media(request.params.checksum);
        response.set('Cache-Control', 'private, max-age=31536000, immutable');
        response.set('X-Content-Type-Options', 'nosniff');
        response.type(image.content_type).send(Buffer.from(image.content));
    } catch (error) { sendError(response, error); }
});

router.get('/images/jobs/:jobId', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(repositoryFor(request).images.get(request.params.jobId)); }
    catch (error) { sendError(response, error); }
});

router.post('/images/jobs/:jobId/abort', (request, response) => {
    try { response.json(abortImageGeneration(request.user.directories.root, { ...request.body, jobId: request.params.jobId })); }
    catch (error) { sendError(response, error); }
});

router.post('/images/jobs/:jobId/retry', (request, response) => {
    try { response.json(repositoryFor(request).images.control({ ...request.body, jobId: request.params.jobId, action: 'retry' })); }
    catch (error) { sendError(response, error); }
});

// Cached clients may not recreate browser-lifetime image requests.
router.post('/images/pollinations', (_request, response) => {
    response.status(410).json({ code: 'IMAGE_JOB_REQUIRED', error: 'Reload to use durable server image jobs.' });
});

import express from 'express';

import { getChatStateRepository } from '../chat-state/registry.js';
import { publicGenerationRun, streamGenerationEvents } from '../multihog/generation-event-stream.js';
import { MultihogStateError } from '../multihog/errors.js';
import { abortNarratorGeneration, getMultihogRepository } from '../multihog/registry.js';

export const router = express.Router();

function multihog(request) {
    return getMultihogRepository(request.user.directories.root);
}

function chatIdentity(request, chatId) {
    return getChatStateRepository(request.user.directories).getLoadIdentity(chatId);
}

function sendError(response, error) {
    const status = Number(error?.status || 500);
    if (status >= 500) console.error('[Generation]', error);
    response.status(status).json({ error: error.message, code: error.code || 'GENERATION_ERROR', details: error.details });
}

router.post('/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueGeneration(request.body || {});
        response.status(202).json(result);
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/active', (request, response) => {
    try {
        const chatId = String(request.query.chatId || '');
        if (!chatId) throw new MultihogStateError('chatId is required.', 'CHAT_ID_REQUIRED', 400);
        // Validate ownership/existence even when this chat has no active run.
        const identity = chatIdentity(request, chatId);
        const run = multihog(request).getActiveGenerationRun(chatId);
        response.set('Cache-Control', 'no-store');
        response.json({ run: run ? publicGenerationRun(run, identity) : null });
    } catch (error) { sendError(response, error); }
});

router.get('/:runId/events', (request, response) => {
    try {
        const repository = multihog(request);
        const runId = String(request.params.runId || '');
        repository.getGenerationRun(runId);
        streamGenerationEvents(request, response, repository, runId, {
            getChatIdentity: chatId => chatIdentity(request, chatId),
        });
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/:runId', (request, response) => {
    try {
        // Disable conditional caching: express auto-computes an ETag for JSON bodies, which makes
        // the browser send If-None-Match on every poll. A 304 has no body, so a naive client can
        // spin forever seeing "no change" even when the run has actually finished or failed.
        response.set('Cache-Control', 'no-store');
        response.set('ETag', false);
        const run = multihog(request).getGenerationRun(String(request.params.runId || ''));
        response.json(publicGenerationRun(run, chatIdentity(request, run.chatId)));
    } catch (error) {
        sendError(response, error);
    }
});

router.post('/:runId/abort', (request, response) => {
    try { response.json(abortNarratorGeneration(request.user.directories.root, String(request.params.runId || ''))); }
    catch (error) { sendError(response, error); }
});

router.post('/:runId/retry', (request, response) => {
    try { response.json(multihog(request).retryGeneration(String(request.params.runId || ''))); }
    catch (error) { sendError(response, error); }
});

router.post('/:runId/continue-stale', (request, response) => {
    try {
        if (!request.body?.mutationId) {
            throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        response.json(multihog(request).waiveFailedJobs({
            runId: String(request.params.runId || ''),
            jobIds: request.body.jobIds,
            inputRevisions: request.body.inputRevisions,
            mutationId: request.body.mutationId,
        }));
    } catch (error) { sendError(response, error); }
});

router.post('/:runId/client-tool', (request, response) => {
    try {
        if (!request.body?.mutationId || !request.body?.jobId) {
            throw new MultihogStateError('mutationId and jobId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        response.json(multihog(request).resumeClientTool({
            jobId: request.body.jobId,
            mutationId: request.body.mutationId,
            toolResult: request.body.toolResult,
        }));
    } catch (error) { sendError(response, error); }
});

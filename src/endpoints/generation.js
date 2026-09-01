import express from 'express';

import { getChatStateRepository } from '../chat-state/registry.js';
import { MultihogStateError } from '../multihog/errors.js';
import { getMultihogRepository } from '../multihog/registry.js';

export const router = express.Router();

function multihog(request) {
    return getMultihogRepository(request.user.directories.root);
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

router.get('/:runId/events', (request, response) => {
    try {
        const repository = multihog(request);
        const run = repository.getGenerationRun(String(request.params.runId || ''));
        const after = Number(request.query.after || 0);
        const events = repository.listEvents({ chatId: run.chatId, after, limit: 500 })
            .filter(event => event.generationId === run.id || event.payload?.runId === run.id);
        response.setHeader('Content-Type', 'text/event-stream');
        response.setHeader('Cache-Control', 'no-cache, no-transform');
        response.setHeader('Connection', 'keep-alive');
        for (const event of events) response.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.write(`event: generation:snapshot\ndata: ${JSON.stringify(run)}\n\n`);
        response.end();
    } catch (error) {
        if (response.headersSent) {
            response.write(`event: generation:error\ndata: ${JSON.stringify({ error: error.message, code: error.code })}\n\n`);
            response.end();
        } else sendError(response, error);
    }
});

router.post('/:runId/abort', (request, response) => {
    try { response.json(multihog(request).abortGeneration(String(request.params.runId || ''))); }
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

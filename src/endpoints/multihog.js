import express from 'express';

import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { MultihogStateError } from '../multihog/errors.js';
import { getMultihogRepository, getMultihogStatus } from '../multihog/registry.js';

export const router = express.Router();

function repositoryFor(request) {
    return getMultihogRepository(request.user.directories.root);
}

function sendError(response, error) {
    const status = error instanceof MultihogStateError ? error.status : 500;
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
        response.json({ events: repositoryFor(request).listEvents({
            chatId: request.query.chatId ? String(request.query.chatId) : null,
            after: Number(request.query.after || 0),
            limit: Number(request.query.limit || 100),
        }) });
    } catch (error) {
        sendError(response, error);
    }
});

router.get('/jobs/status', (request, response) => {
    try {
        const status = repositoryFor(request).getStatus();
        response.json({ healthy: status.healthy, requiredPending: 0, failed: [], generationReady: true });
    } catch (error) {
        sendError(response, error);
    }
});

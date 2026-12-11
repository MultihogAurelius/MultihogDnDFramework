import express from 'express';

import { getChatStateRepository } from '../chat-state/registry.js';
import { getLorebookRepository } from '../lorebooks/registry.js';
import { publicGenerationRun, streamGenerationEvents } from '../multihog/generation-event-stream.js';
import { MultihogStateError } from '../multihog/errors.js';
import { abortNarratorGeneration, getMultihogRepository, readNarratorPreview } from '../multihog/registry.js';
import { readNpcSource } from '../multihog/npc-generation.js';
import { readPromptInspection } from '../multihog/prompt-inspection.js';
import { readSecret } from './secrets.js';

export const router = express.Router();

router.post('/prompts/read', (request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
        response.json(readPromptInspection(multihog(request), getChatStateRepository(request.user.directories), request.body || {},
            { readSecret, directories: request.user.directories }));
    } catch (error) { sendError(response, error); }
});

function multihog(request) {
    return getMultihogRepository(request.user.directories.root);
}

function chatIdentity(request, chatId) {
    return getChatStateRepository(request.user.directories).getLoadIdentity(chatId);
}

function actionContract(request) {
    const { expectedRevision, mutationId } = request.body || {};
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || typeof mutationId !== 'string' || !mutationId.trim()) {
        throw new MultihogStateError('expectedRevision and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    return { expectedRevision, mutationId };
}

function publicActionResult(request, result) {
    return { ...result, run: publicGenerationRun(result.run, chatIdentity(request, result.run.chatId)) };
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

router.post('/tracker/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueTrackerTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/evolution/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueEvolutionTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/lorebook/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueLorebookTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/updater/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueUpdaterTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/character/reference', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(getChatStateRepository(request.user.directories).resolveBiographyCharacter(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/visual/subject', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(getChatStateRepository(request.user.directories).resolveVisualSubject(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/npc/create/read', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(getChatStateRepository(request.user.directories).readNpcCreationTarget(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/npc/create/source', (request, response) => {
    try {
        const body = request.body || {};
        const destination = getChatStateRepository(request.user.directories).readNpcCreationTarget(body);
        if (!Number.isSafeInteger(body.expectedGlobalRevision) || body.expectedGlobalRevision !== destination.globalRevision) {
            response.status(409).json({ error: 'The NPC library/configuration changed. Reopen the creator.', code: 'REVISION_CONFLICT' });
            return;
        }
        const repository = getMultihogRepository(request.user.directories.root);
        response.set('Cache-Control', 'no-store').json(readNpcSource(repository.database, request.user.directories.root, body.source));
    } catch (error) { sendError(response, error); }
});

router.post('/npc/create/commit', (request, response) => {
    try {
        const body = request.body || {};
        const chats = getChatStateRepository(request.user.directories);
        // Authenticate the load contract; the writer independently rechecks every target revision.
        chats.readNpcCreationTarget({ ...body, expectedRevision: body.expectedChatRevision, bookName: body.destination?.book?.name });
        const lore = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const result = getMultihogRepository(request.user.directories.root).createNpcEntry(body, lore);
        try { lore.reconcileProjections(); } catch { /* A projection failure cannot erase an acknowledged entry. */ }
        response.json({ ...result, projection: lore.getStatus() });
    } catch (error) { sendError(response, error); }
});

router.post('/npc/entry/read', (request, response) => {
    try { response.set('Cache-Control', 'no-store').json(getChatStateRepository(request.user.directories).readNpcEditorEntry(request.body || {})); }
    catch (error) { sendError(response, error); }
});

router.post('/npc/entry/commit', (request, response) => {
    try {
        const lore = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const result = getChatStateRepository(request.user.directories).commitNpcEditorEntry(request.body || {}, lore);
        try { lore.reconcileProjections(); } catch { /* The committed rows remain authoritative and projections stay dirty. */ }
        response.json({ ...result, projection: lore.getStatus() });
    } catch (error) { sendError(response, error); }
});

router.post('/architect/references', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).architectReferenceCatalog(request.body || {});
        response.set('Cache-Control', 'no-store').json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/architect/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueArchitectTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
});

router.post('/world/start', (request, response) => {
    try {
        const result = getChatStateRepository(request.user.directories).queueWorldTask(request.body || {});
        response.status(202).json(result);
    } catch (error) { sendError(response, error); }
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
            readPreview: () => readNarratorPreview(request.user.directories.root, runId),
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
    try {
        const contract = actionContract(request);
        const result = abortNarratorGeneration(request.user.directories.root, String(request.params.runId || ''), {
            ...contract,
            ...(request.body?.cancelPostTurn === true ? { cancelPostTurn: true } : {}),
        });
        if (result.aborted && result.run.selectedVariantId) {
            try { getChatStateRepository(request.user.directories).reconcileProjections(); }
            catch { /* The committed reply remains authoritative and its projection stays dirty. */ }
        }
        response.json(publicActionResult(request, result));
    }
    catch (error) { sendError(response, error); }
});

router.post('/:runId/retry', (request, response) => {
    try {
        const result = multihog(request).retryGeneration(String(request.params.runId || ''), actionContract(request));
        response.json(publicActionResult(request, result));
    }
    catch (error) { sendError(response, error); }
});

router.post('/:runId/continue-stale', (request, response) => {
    try {
        const contract = actionContract(request);
        response.json(publicActionResult(request, multihog(request).waiveFailedJobs({
            runId: String(request.params.runId || ''),
            jobIds: request.body.jobIds,
            inputRevisions: request.body.inputRevisions,
            ...contract,
        })));
    } catch (error) { sendError(response, error); }
});

router.post('/:runId/client-tool', (request, response) => {
    try {
        const contract = actionContract(request);
        if (!request.body?.jobId) {
            throw new MultihogStateError('jobId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const run = multihog(request).resumeClientTool({
            runId: String(request.params.runId || ''),
            jobId: request.body.jobId,
            ...contract,
            toolResult: request.body.toolResult,
        });
        response.json(publicGenerationRun(run, chatIdentity(request, run.chatId)));
    } catch (error) { sendError(response, error); }
});

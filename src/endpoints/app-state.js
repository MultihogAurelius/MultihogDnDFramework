import express from 'express';

import {
    createDatabaseBackup,
    listDatabaseBackupsForUserRoot,
    restoreDatabaseBackup,
    verifyNamedBackupForUserRoot,
} from '../app-state/backup.js';
import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from '../app-state/document-types.js';
import { AppStateError } from '../app-state/errors.js';
import { closeAppStateRepository, getAppStateRepository, getAppStateStatus } from '../app-state/registry.js';

export const router = express.Router();

function repositoryFor(request) {
    return getAppStateRepository(request.user.directories.root);
}

function sendError(response, error) {
    const status = error instanceof AppStateError ? error.status : 500;
    if (status >= 500) console.error('[App State]', error);
    response.status(status).json({ error: error.message, code: error.code || 'APP_STATE_ERROR', details: error.details });
}

function commit(repository, body, type, key) {
    return repository.commitDocument({
        type,
        key,
        value: body.value,
        expectedRevision: body.expectedRevision,
        mutationId: body.mutationId,
        leaseToken: body.leaseToken,
        checkpointReason: body.checkpointReason,
    });
}

router.post('/status', (request, response) => response.json(getAppStateStatus(request.user.directories.root)));

router.post('/lease/acquire', (request, response) => {
    try { response.json(repositoryFor(request).acquireLease(request.body.ownerId)); } catch (error) { sendError(response, error); }
});
router.post('/lease/renew', (request, response) => {
    try { response.json(repositoryFor(request).renewLease(request.body.leaseToken)); } catch (error) { sendError(response, error); }
});
router.post('/lease/release', (request, response) => {
    try { response.json({ released: repositoryFor(request).releaseLease(request.body.leaseToken) }); } catch (error) { sendError(response, error); }
});

router.post('/multihog/bootstrap', (request, response) => {
    try {
        const repository = repositoryFor(request);
        const global = repository.getDocument(DOCUMENT_TYPES.MULTIHOG_GLOBAL, SINGLETON_DOCUMENT_KEY);
        const campaigns = repository.listDocuments(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN);
        const campaign = request.body.chatId ? campaigns.find(item => item.key === String(request.body.chatId)) || null : null;
        response.json({ global, campaign, campaigns, campaignCount: campaigns.length });
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/get', (request, response) => {
    try {
        const document = repositoryFor(request).getDocument(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, String(request.body.chatId || ''));
        response.json({ document });
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/global/save', (request, response) => {
    try { response.json(commit(repositoryFor(request), request.body, DOCUMENT_TYPES.MULTIHOG_GLOBAL, SINGLETON_DOCUMENT_KEY)); } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/save', (request, response) => {
    try {
        const chatId = String(request.body.chatId || '');
        if (!chatId) return response.status(400).json({ error: 'chatId is required.' });
        response.json(commit(repositoryFor(request), request.body, DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, chatId));
    } catch (error) { sendError(response, error); }
});

router.post('/checkpoints/create', (request, response) => {
    try {
        const repository = repositoryFor(request);
        repository.assertWriterLease(request.body.leaseToken);
        const id = repository.createCheckpoint(request.body.type, request.body.key, 'manual');
        response.json({ id });
    } catch (error) { sendError(response, error); }
});
router.post('/checkpoints/list', (request, response) => {
    try { response.json(repositoryFor(request).listCheckpoints(request.body.type, request.body.key)); } catch (error) { sendError(response, error); }
});
router.post('/backups/create', async (request, response) => {
    try {
        const repository = repositoryFor(request);
        repository.assertWriterLease(request.body.leaseToken);
        response.json(await createDatabaseBackup(repository, 'manual'));
    } catch (error) { sendError(response, error); }
});
router.post('/backups/list', (request, response) => {
    try { response.json(listDatabaseBackupsForUserRoot(request.user.directories.root)); } catch (error) { sendError(response, error); }
});
router.post('/backups/verify', async (request, response) => {
    try {
        const result = await verifyNamedBackupForUserRoot(request.user.directories.root, request.body.name);
        if (!result) return response.sendStatus(404);
        response.json(result);
    } catch (error) { sendError(response, error); }
});
router.post('/backups/restore', async (request, response) => {
    try {
        if (request.body.confirm !== 'RESTORE') return response.status(400).json({ error: 'Explicit restore confirmation is required.' });
        const result = await restoreDatabaseBackup(
            request.user.directories.root,
            request.body.name,
            closeAppStateRepository,
        );
        if (!result) return response.sendStatus(404);
        response.on('finish', () => setTimeout(() => process.exit(0), 100));
        response.json({ ...result, restarting: true });
    } catch (error) { sendError(response, error); }
});

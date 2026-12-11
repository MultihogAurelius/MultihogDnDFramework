import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
import { closeLorebookRepository } from '../lorebooks/registry.js';
import { closeChatStateRepository } from '../chat-state/registry.js';

export const router = express.Router();

router.use('/multihog', (_request, response) => response.status(410).json({
    error: 'The extension-era Multihog state API has been retired. Reload the application.',
    code: 'MULTIHOG_RUNTIME_RETIRED',
}));

function repositoryFor(request) {
    return getAppStateRepository(request.user.directories.root);
}

function sendError(response, error) {
    const status = error instanceof AppStateError ? error.status : 500;
    if (status >= 500) console.error('[App State]', error);
    response.status(status).json({ error: error.message, code: error.code || 'APP_STATE_ERROR', details: error.details });
}

function commit(repository, body, type, key) {
    if (!body?.mutationId || !Number.isInteger(body?.expectedRevision)) {
        throw new AppStateError('Revisioned save contract is required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    return repository.commitDocument({
        type,
        key,
        value: body.value,
        expectedRevision: body.expectedRevision,
        mutationId: body.mutationId,
    });
}

function inspectAppState(request, response) {
    response.set('Cache-Control', 'no-store');
    const root = request.user.directories.root;
    const status = getAppStateStatus(root);
    try {
        const storage = status.healthy ? getAppStateRepository(root).getStorageMetrics() : null;
        response.json({ ...status, storage });
    } catch (error) {
        console.error('[App State] Database inspection failed:', error);
        response.status(500).json({ code: 'APP_STATE_INSPECTION_FAILED', error: error.message });
    }
}

router.route('/status').get(inspectAppState).post(inspectAppState);

router.post('/scenario-library/get', (request, response) => {
    try {
        const document = repositoryFor(request).getDocument(DOCUMENT_TYPES.SCENARIO_LIBRARY, SINGLETON_DOCUMENT_KEY);
        response.json({ scenarios: document?.value ?? [], revision: document?.revision ?? 0 });
    } catch (error) { sendError(response, error); }
});

router.post('/scenario-library/save', (request, response) => {
    try {
        const { value } = request.body ?? {};
        const ids = new Set();
        if (!Array.isArray(value) || value.some(scenario => {
            if (!scenario || typeof scenario !== 'object') return true;
            const { id, title, openingScene, context } = scenario;
            if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) || ids.has(id)) return true;
            ids.add(id);
            return typeof title !== 'string' || !title.trim() || (openingScene !== undefined && typeof openingScene !== 'string')
                || typeof context !== 'string' || !(openingScene?.trim() || context.trim());
        })) {
            throw new AppStateError('Each scenario needs a unique ID, a title, and some initial scenario or lore.', 'INVALID_SCENARIOS', 400);
        }
        response.json(commit(repositoryFor(request), request.body, DOCUMENT_TYPES.SCENARIO_LIBRARY, SINGLETON_DOCUMENT_KEY));
    } catch (error) { sendError(response, error); }
});

router.post('/multihog/bootstrap', (request, response) => {
    try {
        const repository = repositoryFor(request);
        const global = repository.getDocument(DOCUMENT_TYPES.MULTIHOG_GLOBAL, SINGLETON_DOCUMENT_KEY);
        const campaignKey = String(request.body.chatId || '');
        const campaign = campaignKey ? repository.getDocument(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, campaignKey) : null;
        const campaignCount = Number(repository.database.prepare(`SELECT count(*) AS count FROM documents
            WHERE document_type = ?`).get(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN).count);
        response.json({ global, campaign, campaignCount });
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

router.post('/multihog/campaign/clone', (request, response) => {
    try {
        if (!request.body?.mutationId || !Number.isInteger(request.body?.expectedRevision)) {
            return response.status(428).json({ error: 'Revisioned clone contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        response.json(repositoryFor(request).cloneCampaign(
            String(request.body.sourceChatId || ''), String(request.body.targetChatId || ''),
            request.body.mutationId, request.body.expectedRevision,
        ));
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/rekey', (request, response) => {
    try {
        if (!Number.isInteger(request.body?.expectedRevision)) {
            return response.status(428).json({ error: 'Revisioned rekey contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        response.json(repositoryFor(request).rekeyCampaign(
            String(request.body.sourceChatId || ''), String(request.body.targetChatId || ''), request.body.expectedRevision,
        ));
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/delete', (request, response) => {
    try {
        if (!Number.isInteger(request.body?.expectedRevision)) {
            return response.status(428).json({ error: 'Revisioned delete contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        response.json(repositoryFor(request).deleteCampaign(
            String(request.body.chatId || ''), request.body.expectedRevision,
        ));
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/history/list', (request, response) => {
    try { response.json(repositoryFor(request).listCampaignHistory(String(request.body.chatId || ''))); } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/history/undo', (request, response) => {
    try {
        response.json(repositoryFor(request).mutateCampaignHistory(String(request.body.chatId || ''), 'undo', {
            expectedRevision: request.body.expectedRevision,
            currentMapSnapshot: request.body.currentMapSnapshot,
        }));
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/history/redo', (request, response) => {
    try {
        response.json(repositoryFor(request).mutateCampaignHistory(String(request.body.chatId || ''), 'redo', {
            expectedRevision: request.body.expectedRevision,
            currentMapSnapshot: request.body.currentMapSnapshot,
        }));
    } catch (error) { sendError(response, error); }
});
router.post('/multihog/campaign/history/clear', (request, response) => {
    try { response.json(repositoryFor(request).clearCampaignHistory(String(request.body.chatId || ''))); } catch (error) { sendError(response, error); }
});
router.post('/multihog/media/store', (request, response) => {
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
router.post('/backups/create', async (request, response) => {
    try { response.json(await createDatabaseBackup(repositoryFor(request), 'manual')); } catch (error) { sendError(response, error); }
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
            (userRoot) => {
                closeLorebookRepository(userRoot);
                closeChatStateRepository(userRoot);
                closeAppStateRepository(userRoot);
            },
        );
        if (!result) return response.sendStatus(404);
        response.on('finish', () => setTimeout(() => process.exit(0), 100));
        response.json({ ...result, restarting: true });
    } catch (error) { sendError(response, error); }
});

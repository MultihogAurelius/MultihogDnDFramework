import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';
import {
    listLorebookBackupsForUserRoot,
    restoreLorebookBackup,
    verifyNamedLorebookBackupForUserRoot,
} from '../lorebooks/backup.js';
import { closeLorebookRepository, getLorebookRepository, getLorebookStatus } from '../lorebooks/registry.js';
import { closeAppStateRepository } from '../app-state/registry.js';
import { closeChatStateRepository } from '../chat-state/registry.js';
import { LorebookError } from '../lorebooks/errors.js';

/**
 * Reads a World Info file and returns its contents
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} worldInfoName Name of the World Info file
 * @param {boolean} allowDummy If true, returns an empty object if the file doesn't exist
 * @returns {object} World Info file contents
 */
export function readWorldInfoFile(directories, worldInfoName, allowDummy) {
    const dummyObject = allowDummy ? { entries: {} } : null;

    if (!worldInfoName) {
        return dummyObject;
    }

    const repository = getLorebookRepository(directories.root, directories.worlds);
    const worldInfo = repository.getBook(worldInfoName);
    if (!worldInfo) {
        console.error(`World info ${worldInfoName} doesn't exist.`);
        return dummyObject;
    }
    return worldInfo;
}

function sendLorebookError(response, error) {
    if (error?.code === 'DATABASE_UNAVAILABLE') {
        return response.status(503).json({ error: error.message, code: error.code });
    }
    if (error instanceof LorebookError) {
        return response.status(error.status).json({ error: error.message, code: error.code, details: error.details });
    }
    console.error('Lorebook request failed:', error);
    return response.status(500).json({ error: error?.message || 'Lorebook request failed.', code: 'LOREBOOK_ERROR' });
}

export const router = express.Router();

router.post('/list', async (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const data = repository.listBooks().map(book => ({
            file_id: book.name,
            name: book.metadata?.name || book.name,
            extensions: _.isObjectLike(book.metadata?.extensions) ? book.metadata.extensions : {},
            revision: book.revision,
            scoped: book.scoped,
        }));
        response.setHeader('Cache-Control', 'no-store');
        return response.send(data);
    } catch (err) {
        return sendLorebookError(response, err);
    }
});

router.post('/get', (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const unscopedOnly = request.body.unscopedOnly === true;
        const file = repository.getBook(request.body.name, { unscopedOnly });
        if (unscopedOnly) {
            response.setHeader('Cache-Control', 'no-store');
            if (!file) return response.status(404).json({ error: 'No globally available lorebook has that name.' });
        }
        response.setHeader('X-Lorebook-Revision', String(repository.getBookRevision(request.body.name)));
        response.setHeader('X-Lorebook-ID', String(repository.getBookId(request.body.name)));
        return response.send(file || { entries: {} });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/rename', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .renameBook(request.body || {}));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/delete', (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const result = repository.deleteBook(request.body.name);
        if (!result.deleted) return response.sendStatus(404);
        return response.sendStatus(200);
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/import', (request, response) => {
    if (!request.file) return response.sendStatus(400);

    const filename = `${path.parse(sanitize(request.file.originalname)).name}.json`;

    let fileContents = null;

    if (request.body.convertedData) {
        fileContents = request.body.convertedData;
    } else {
        const pathToUpload = path.join(request.file.destination, request.file.filename);
        fileContents = fs.readFileSync(pathToUpload, 'utf8');
        fs.unlinkSync(pathToUpload);
    }

    try {
        const worldContent = JSON.parse(fileContents);
        if (!('entries' in worldContent)) {
            throw new Error('File must contain a world info entries list');
        }
    } catch (err) {
        return response.status(400).send('Is not a valid world info file');
    }

    const worldName = path.parse(filename).name;

    if (!worldName) {
        return response.status(400).send('World file must have a name');
    }

    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const result = repository.replaceBook(worldName, JSON.parse(fileContents));
        return response.send({ name: worldName, revision: result.revision });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/edit', (request, response) => {
    if (!request.body) {
        return response.sendStatus(400);
    }

    if (!request.body.name) {
        return response.status(400).send('World file must have a name');
    }

    try {
        if (!('entries' in request.body.data)) {
            throw new Error('World info must contain an entries list');
        }
    } catch (err) {
        return response.status(400).send('Is not a valid world info file');
    }

    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const result = repository.replaceBook(request.body.name, request.body.data, {
            expectedRevision: Number.isInteger(request.body.expectedRevision) ? request.body.expectedRevision : undefined,
            scopeId: request.body.scopeId,
            categoryByUid: request.body.categoryByUid,
        });
        return response.send({ ok: true, bookId: result.bookId, revision: result.revision, data: result.data, projection: result.projection });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/catalog', (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const scopeId = request.body?.scopeId;
        if (request.body?.includeScopeState && (typeof scopeId !== 'string' || !scopeId.trim())) {
            return response.status(400).json({ error: 'A campaign scope is required.', code: 'SCOPE_REQUIRED' });
        }
        const scope = request.body?.includeScopeState ? repository.getScopeState(scopeId) : null;
        return response.json({
            books: repository.listScopeBooks(scopeId),
            ...(scope ? { scopeState: { revision: scope.revision, value: Object.fromEntries(
                ['activeRouterKeys', 'activeWorldKeys', 'pinnedRouterKeys'].map(key => [key, scope.value[key] || []]),
            ) } } : {}),
            entries: repository.catalog({
            scopeId,
            bookNames: request.body?.bookNames,
            excludeIds: request.body?.excludeIds,
        }) });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/entries/read', (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        const ids = Array.isArray(request.body?.ids) ? request.body.ids : [request.body?.id].filter(Boolean);
        if (request.body?.includeEditTargets) {
            if (typeof request.body?.scopeId !== 'string' || !request.body.scopeId.trim()) {
                return response.status(400).json({ error: 'An explicit edit scope is required.', code: 'SCOPE_REQUIRED' });
            }
            return response.set('Cache-Control', 'no-store').json(repository.readEntriesForEditing(ids, request.body.scopeId));
        }
        return response.json({ entries: repository.readEntries(ids) });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/entries/search', (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        return response.json({ entries: repository.searchEntries(request.body?.query, {
            scopeId: request.body?.scopeId,
            bookNames: request.body?.bookNames,
            limit: request.body?.limit,
        }) });
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/entries/commit', (request, response) => {
    try {
        if (request.body?.scopeState !== undefined && !Number.isInteger(request.body?.expectedScopeRevision)) {
            return response.status(428).json({ error: 'Revisioned lore scope contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        return response.json(repository.commitEntries({
            scopeId: request.body?.scopeId,
            mutationId: request.body?.mutationId,
            operations: request.body?.operations,
            scopeState: request.body?.scopeState,
            expectedScopeRevision: request.body?.expectedScopeRevision,
        }));
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.post('/history/list', (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        return response.json(repository.inspectHistory(request.body?.scopeId));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/history/undo', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .commitHistory({ ...request.body, action: 'undo' }));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/history/redo', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .commitHistory({ ...request.body, action: 'redo' }));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/history/clear', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .commitHistory({ ...request.body, action: 'clear' }));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/scope/delete', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .deleteScope(request.body?.scopeId));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/scope/save', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .saveScopeState({
                scopeId: request.body?.scopeId,
                mutationId: request.body?.mutationId,
                expectedRevision: request.body?.expectedRevision,
                state: request.body?.scopeState,
            }));
    } catch (error) { return sendLorebookError(response, error); }
});

/** Scope bodies are a state read, not an accidental side effect of history inspection. */
router.post('/scope/get', (request, response) => {
    const scopeId = request.body?.scopeId;
    if (typeof scopeId !== 'string' || !scopeId.trim()) {
        return response.status(400).json({ error: 'An explicit lore scope is required.', code: 'SCOPE_REQUIRED' });
    }
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        return response.json({ scopeId, scopeState: repository.getScopeState(scopeId) });
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/scope/view', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .getScopeView(request.body?.scopeId));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/scope/commit', (request, response) => {
    try {
        return response.json(getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .commitScopeIntent(request.body));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/entries/move', (request, response) => {
    try {
        const repository = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        return response.json(repository.moveEntry(request.body || {}));
    } catch (error) {
        return sendLorebookError(response, error);
    }
});

router.get('/status', (request, response) => response.json(getLorebookStatus(request.user.directories.root)));

router.post('/backups/list', (request, response) => {
    try {
        return response.json(listLorebookBackupsForUserRoot(request.user.directories.root));
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/backups/verify', async (request, response) => {
    try {
        const result = await verifyNamedLorebookBackupForUserRoot(request.user.directories.root, request.body?.name);
        if (!result) return response.sendStatus(404);
        return response.json(result);
    } catch (error) { return sendLorebookError(response, error); }
});

router.post('/backups/restore', async (request, response) => {
    try {
        if (request.body?.confirm !== 'RESTORE') {
            return response.status(400).json({ error: 'Explicit restore confirmation is required.' });
        }
        const result = await restoreLorebookBackup(
            request.user.directories.root,
            request.body?.name,
            (userRoot) => {
                closeLorebookRepository(userRoot);
                closeChatStateRepository(userRoot);
                closeAppStateRepository(userRoot);
            },
        );
        if (!result) return response.sendStatus(404);
        response.on('finish', () => setTimeout(() => process.exit(0), 100));
        return response.json({ ...result, restarting: true });
    } catch (error) { return sendLorebookError(response, error); }
});

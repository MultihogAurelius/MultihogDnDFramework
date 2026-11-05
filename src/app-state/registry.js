import fs from 'node:fs';
import path from 'node:path';

import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from './document-types.js';
import { AppStateError } from './errors.js';
import { AppStateRepository } from './repository.js';
import { assertUserStateAvailable } from '../user-state/initialization.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';

const repositories = new Map();
const failures = new Map();

export async function initializeAppState() {
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            initializeAppStateRoot(directories.root);
            console.log(`[App State] SQLite ready for ${handle}.`);
        } catch (error) {
            console.error(`[App State] SQLite is unavailable for ${handle}. All writes are blocked.`, error);
        }
    }
    if (repositories.size === 0 && failures.size > 0) {
        console.error('[App State] No writable user database is available. Recovery endpoints will remain online.');
    }
}

export function initializeAppStateRoot(userRoot) {
    if (repositories.has(userRoot)) return repositories.get(userRoot);
    try {
        assertUserStateAvailable(userRoot);
        const repository = new AppStateRepository(userRoot);
        if (!repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY)) {
            repository.commitDocument({
                type: DOCUMENT_TYPES.NATIVE_SETTINGS,
                key: SINGLETON_DOCUMENT_KEY,
                value: {},
                expectedRevision: 0,
                mutationId: 'first-party:initialize-native-settings',
            });
        }
        for (const filename of ['multihog_state_a.bin', 'multihog_state_b.bin']) {
            const retired = path.join(userRoot, 'files', filename);
            try { fs.rmSync(retired, { force: true }); } catch (error) {
                console.warn(`[App State] Could not remove retired checkpoint ${filename}:`, error.message);
            }
        }
        repositories.set(userRoot, repository);
        failures.delete(userRoot);
        return repository;
    } catch (error) {
        failures.set(userRoot, error);
        throw error;
    }
}

export function getAppStateRepository(userRoot) {
    const repository = repositories.get(userRoot);
    if (repository) return repository;
    const failure = failures.get(userRoot);
    if (!failure) return initializeAppStateRoot(userRoot);
    throw new AppStateError('The application database is unavailable. All writes are blocked.', 'DATABASE_UNAVAILABLE', 503, {
        reason: failure?.message || 'Database was not initialized.',
    });
}

export function getAppStateStatus(userRoot) {
    const repository = repositories.get(userRoot);
    const failure = failures.get(userRoot);
    return {
        healthy: Boolean(repository),
        databasePath: repository?.databasePath || null,
        error: failure?.message || null,
    };
}

export function closeAppStateRepository(userRoot) {
    const repository = repositories.get(userRoot);
    repository?.close();
    repositories.delete(userRoot);
    failures.delete(userRoot);
}

export function closeAllAppStateRepositories() {
    for (const repository of repositories.values()) repository.close();
    repositories.clear();
}

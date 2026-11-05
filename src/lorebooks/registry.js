import { LorebookRepository } from './repository.js';
import { assertUserStateAvailable } from '../user-state/initialization.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';

const repositories = new Map();
const failures = new Map();

export async function initializeLorebooks() {
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            initializeLorebookRoot(directories.root, directories.worlds);
            console.log(`[Lorebooks] SQLite ready for ${handle}.`);
        } catch (error) {
            failures.set(directories.root, error);
            console.error(`[Lorebooks] SQLite is unavailable for ${handle}.`, error);
        }
    }
}

export function initializeLorebookRoot(userRoot, worldsDirectory) {
    if (repositories.has(userRoot)) return repositories.get(userRoot);
    assertUserStateAvailable(userRoot);
    const repository = new LorebookRepository(userRoot, { worldsDirectory });
    repositories.set(userRoot, repository);
    failures.delete(userRoot);
    return repository;
}

export function getLorebookRepository(userRoot, worldsDirectory) {
    const repository = repositories.get(userRoot);
    if (repository) return repository;
    const failure = failures.get(userRoot);
    if (failure) throw failure;
    return initializeLorebookRoot(userRoot, worldsDirectory);
}

export function getLorebookStatus(userRoot) {
    const repository = repositories.get(userRoot);
    const failure = failures.get(userRoot);
    return repository?.getStatus() || {
        healthy: false,
        writable: false,
        databasePath: null,
        dirtyBooks: 0,
        tombstones: 0,
        error: failure?.message || 'Lorebook repository has not initialized.',
    };
}

export function closeLorebookRepository(userRoot) {
    repositories.get(userRoot)?.close();
    repositories.delete(userRoot);
    failures.delete(userRoot);
}

export function closeAllLorebookRepositories() {
    for (const repository of repositories.values()) repository.close();
    repositories.clear();
    failures.clear();
}

import { getAllUserHandles, getUserDirectories } from '../users.js';
import { MultihogStateError } from './errors.js';
import { MultihogRepository } from './repository.js';

const repositories = new Map();
const failures = new Map();

export async function initializeMultihog() {
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            initializeMultihogRoot(directories.root);
            console.log(`[Multihog] First-party runtime ready for ${handle}.`);
        } catch (error) {
            failures.set(directories.root, error);
            console.error(`[Multihog] Recovery mode for ${handle}. Writes are blocked.`, error);
        }
    }
}

export function initializeMultihogRoot(userRoot) {
    if (repositories.has(userRoot)) return repositories.get(userRoot);
    const priorFailure = failures.get(userRoot);
    if (priorFailure) throw priorFailure;
    try {
        const repository = new MultihogRepository(userRoot);
        repositories.set(userRoot, repository);
        failures.delete(userRoot);
        return repository;
    } catch (error) {
        failures.set(userRoot, error);
        throw error;
    }
}

export function getMultihogRepository(userRoot) {
    const repository = repositories.get(userRoot);
    if (repository) return repository;
    const failure = failures.get(userRoot);
    if (!failure) return initializeMultihogRoot(userRoot);
    throw new MultihogStateError('The Multihog runtime is in recovery mode.', 'DATABASE_UNAVAILABLE', 503, {
        reason: failure.message,
    });
}

export function getMultihogStatus(userRoot) {
    const repository = repositories.get(userRoot);
    const failure = failures.get(userRoot);
    return repository?.getStatus() || {
        healthy: false,
        writable: false,
        databasePath: null,
        error: failure?.message || 'Multihog has not initialized.',
    };
}

export function closeMultihogRepository(userRoot) {
    repositories.get(userRoot)?.close();
    repositories.delete(userRoot);
    failures.delete(userRoot);
}

export function closeAllMultihogRepositories() {
    for (const repository of repositories.values()) repository.close();
    repositories.clear();
    failures.clear();
}

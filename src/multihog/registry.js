import { getChatStateRepository } from '../chat-state/registry.js';
import { getLorebookRepository } from '../lorebooks/registry.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { MultihogStateError } from './errors.js';
import { GenerationCoordinator } from './generation-coordinator.js';
import { createProviderDispatcher } from './provider-dispatch.js';
import { MultihogRepository } from './repository.js';
import { assertUserStateAvailable } from '../user-state/initialization.js';

const repositories = new Map();
const coordinators = new Map();
const failures = new Map();

export async function initializeMultihog() {
    const { readSecret } = await import('../endpoints/secrets.js');
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            initializeMultihogRoot(directories.root, { directories, readSecret });
            console.log(`[Multihog] First-party runtime ready for ${handle}.`);
        } catch (error) {
            failures.set(directories.root, error);
            console.error(`[Multihog] Recovery mode for ${handle}. Writes are blocked.`, error);
        }
    }
}

export function initializeMultihogRoot(userRoot, options = {}) {
    if (repositories.has(userRoot)) return repositories.get(userRoot);
    const priorFailure = failures.get(userRoot);
    if (priorFailure) throw priorFailure;
    try {
        assertUserStateAvailable(userRoot);
        const repository = new MultihogRepository(userRoot);
        repositories.set(userRoot, repository);
        const directories = options.directories || null;
        let chats = options.chats || null;
        if (!chats && directories) {
            try { chats = getChatStateRepository(directories); } catch { chats = null; }
        }
        let lore = options.lore || null;
        if (!lore && directories) {
            try { lore = getLorebookRepository(directories.root, directories.worlds); } catch { lore = null; }
        }
        const readSecret = options.readSecret;
        const provider = options.provider ?? (directories && readSecret
            ? createProviderDispatcher({ directories, readSecret })
            : null);
        const coordinator = new GenerationCoordinator(repository, {
            chats,
            lore,
            provider,
            directories,
            tools: options.tools,
            readSecret,
            imageFetch: options.imageFetch,
        });
        coordinator.start();
        coordinators.set(userRoot, coordinator);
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

export function abortUtilityGeneration(userRoot, runId, mutationId) {
    const coordinator = coordinators.get(userRoot);
    if (!coordinator) {
        return getMultihogRepository(userRoot).abortUtilityRun({ runId, mutationId });
    }
    return coordinator.abortUtility(runId, mutationId);
}

export function abortImageGeneration(userRoot, request) {
    const coordinator = coordinators.get(userRoot);
    return coordinator ? coordinator.abortImage(request)
        : getMultihogRepository(userRoot).images.control({ ...request, action: 'abort' });
}

export function abortNarratorGeneration(userRoot, runId, options) {
    const coordinator = coordinators.get(userRoot);
    return coordinator ? coordinator.abortGeneration(runId, options) : getMultihogRepository(userRoot).abortGeneration(runId, options);
}

export function readNarratorPreview(userRoot, runId) {
    return coordinators.get(userRoot)?.readNarratorPreview(runId);
}

export function commitRuntimePower(userRoot, input) {
    const coordinator = coordinators.get(userRoot);
    return coordinator ? coordinator.commitRuntimePower(input) : getMultihogRepository(userRoot).commitRuntimePower(input);
}

export function closeMultihogRepository(userRoot) {
    coordinators.get(userRoot)?.stop();
    coordinators.delete(userRoot);
    repositories.get(userRoot)?.close();
    repositories.delete(userRoot);
    failures.delete(userRoot);
}

export function closeAllMultihogRepositories() {
    for (const coordinator of coordinators.values()) coordinator.stop();
    coordinators.clear();
    for (const repository of repositories.values()) repository.close();
    repositories.clear();
    failures.clear();
}

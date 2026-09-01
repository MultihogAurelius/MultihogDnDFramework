import { ChatStateRepository } from './repository.js';
import { ChatStateError } from './errors.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { initializeUserStateDatabase } from '../user-state/initialization.js';
import { recoverUserStateDatabase } from '../user-state/recovery.js';

const repositories = new Map();
const failures = new Map();

export async function initializeUnifiedUserState() {
    const errors = [];
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            try {
                initializeUserStateDatabase(directories);
            } catch (error) {
                console.error(`[User State] Primary database check failed for ${handle}; attempting verified recovery.`, error);
                const recovered = recoverUserStateDatabase(directories);
                console.warn(`[User State] Recovered ${handle} from ${recovered.recoveredFrom}.`);
            }
            console.log(`[User State] Unified SQLite ready for ${handle}.`);
        } catch (error) {
            failures.set(directories.root, error);
            errors.push({ handle, error });
            console.error(`[User State] Initialization failed for ${handle}. Writes are blocked.`, error);
        }
    }
    if (errors.length) {
        throw new ChatStateError('One or more user databases could not be initialized safely.',
            'INITIALIZATION_FAILED', 503, { users: errors.map(item => ({ handle: item.handle, reason: item.error.message })) });
    }
}

export function initializeChatStateRoot(directories) {
    if (repositories.has(directories.root)) return repositories.get(directories.root);
    const priorFailure = failures.get(directories.root);
    if (priorFailure) throw priorFailure;
    try {
        const repository = new ChatStateRepository(directories);
        repositories.set(directories.root, repository);
        return repository;
    } catch (error) {
        failures.set(directories.root, error);
        throw error;
    }
}

export async function initializeChats() {
    for (const handle of await getAllUserHandles()) {
        const directories = getUserDirectories(handle);
        try {
            initializeChatStateRoot(directories);
            console.log(`[Chats] SQLite ready for ${handle}.`);
        } catch (error) {
            console.error(`[Chats] SQLite is unavailable for ${handle}. Writes are blocked.`, error);
        }
    }
}

export function getChatStateRepository(directories) {
    const repository = repositories.get(directories.root);
    if (repository) return repository;
    const failure = failures.get(directories.root);
    if (failure) {
        throw new ChatStateError('The chat database is unavailable. All writes are blocked.',
            'DATABASE_UNAVAILABLE', 503, { reason: failure.message });
    }
    return initializeChatStateRoot(directories);
}

export function getChatStateStatus(directories) {
    const repository = repositories.get(directories.root);
    const failure = failures.get(directories.root);
    return repository?.getStatus() || {
        healthy: false,
        writable: false,
        databasePath: null,
        error: failure?.message || 'Chat repository has not initialized.',
    };
}

export function closeChatStateRepository(userRoot) {
    repositories.get(userRoot)?.close();
    repositories.delete(userRoot);
    failures.delete(userRoot);
}

export function closeAllChatStateRepositories() {
    for (const repository of repositories.values()) repository.close();
    repositories.clear();
    failures.clear();
}

import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitLibraryPlayerCardValue, registerStateSaveDrain }
    from '../extensions/multihog/src/state/sqlite-state-store.js';

const conflict = () => Object.assign(new Error('The inspected library or Player Card campaign changed. Reopen the library.'), { code: 'REVISION_CONFLICT' });

/** One displayed library record, one loaded campaign, one exact retriable installation. */
export async function captureLibraryPlayerCard(libraryId, expectedGlobalRevision, {
    identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent, flush = flushStateSaves,
    write = commitLibraryPlayerCardValue, register = registerStateSaveDrain, mutationId = generateUuid,
} = {}) {
    const loaded = identity(), target = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision, loadToken: loaded.loadToken }, fence = signal();
    let pending, running, installed, unregister;
    const assertCurrent = () => {
        const current = identity();
        if (fence.aborted || current.state !== 'loaded' || current.chatId !== target.chatId || current.revision !== target.revision) throw conflict();
        if (installed) {
            const tracker = read('tracker', { chatId: target.chatId, fields: ['playerCharacter'] });
            const card = installed.value?.playerCharacter;
            if (tracker.scopeId !== target.chatId || !card || ['name', 'bio', 'wordCount', 'timestamp']
                .some(key => tracker.value.playerCharacter?.[key] !== card[key])) throw conflict();
        }
    };
    if (target.state !== 'loaded' || !target.chatId || !target.loadToken) throw conflict();
    await flush(); assertCurrent();
    const global = read('global-config', { fields: ['npcLibrary'] });
    const tracker = read('tracker', { chatId: target.chatId, fields: ['playerCharacter'] });
    const record = structuredClone(global.value.npcLibrary?.find(row => row.id === libraryId));
    if (global.scopeId !== 'current' || global.revision !== expectedGlobalRevision || tracker.scopeId !== target.chatId || !record) throw conflict();
    const install = () => {
        assertCurrent();
        if (installed) return Promise.resolve(structuredClone(installed));
        if (running) return running;
        if (!pending) {
            pending = { chatId: target.chatId, expectedChatRevision: target.revision, expectedTrackerRevision: tracker.revision,
                expectedGlobalRevision, libraryId, loadToken: target.loadToken, mutationId: mutationId() };
            unregister = register(install);
        }
        running = (async () => {
            const result = await write(pending);
            installed = result; pending = null; unregister?.(); unregister = null;
            assertCurrent(); return structuredClone(result);
        })().finally(() => { running = null; });
        return running;
    };
    return { chatId: target.chatId, record: Object.freeze(record), previous: tracker.value.playerCharacter,
        assertCurrent, install, get installed() { return Boolean(installed); } };
}

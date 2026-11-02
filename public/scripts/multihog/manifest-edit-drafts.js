import { readManifestPinTarget } from './lore-catalog.js';

/** Unsaved form text only. Never persisted or used as committed campaign state. */
export function createManifestDraftStore({ targetFor = readManifestPinTarget } = {}) {
    const chats = new Map();
    function target(item) {
        const value = targetFor(item);
        return value?.chatId && value.id === item?.id ? value : null;
    }
    const get = item => {
        const key = target(item);
        return key ? chats.get(key.chatId)?.get(key.id) : undefined;
    };
    function discard(chatId, entryId) {
        const entries = chats.get(chatId);
        const removed = entries?.delete(entryId) || false;
        if (entries?.size === 0) chats.delete(chatId);
        return removed;
    }
    return Object.freeze({
        get, has: item => get(item) !== undefined,
        set(item, value) {
            const key = target(item);
            if (!key || !value || Object.keys(value).some(field => !['content', 'keys', 'comment'].includes(field) || typeof value[field] !== 'string')) {
                throw new TypeError('An inspected entry and text-only manifest draft are required.');
            }
            let entries = chats.get(key.chatId);
            if (!entries) { entries = new Map(); chats.set(key.chatId, entries); }
            entries.set(key.id, Object.freeze({ ...value }));
        },
        delete(item) { const key = target(item); return key ? discard(key.chatId, key.id) : false; },
        discard,
    });
}

export const manifestDrafts = createManifestDraftStore();

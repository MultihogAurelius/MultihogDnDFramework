import { flushStateSaves } from './extensions/multihog/src/state/sqlite-state-store.js';

const OUTBOX_DATABASE = 'sillytavern-chat-outbox';
const OUTBOX_STORE = 'pending-mutations';

let current = { chatId: '', name: '', revision: 0, loadToken: '', state: 'unloaded', conflict: null };
let chatView = new AbortController();
const queues = new Map();

/** Cancels UI observers, never the durable jobs belonging to this chat. Not a stored identity. */
function replaceChatView() {
    chatView.abort();
    chatView = new AbortController();
}

export function getChatViewSignal() {
    return chatView.signal;
}

export function invalidateChatView() {
    replaceChatView();
}

export function isEphemeralChatOutboxRecord(record) {
    return record?.url === '/api/chats/select'
        || /^\/api\/chats\/stream\/(?:start|checkpoint|finish|abort)$/.test(String(record?.url || ''));
}

function openOutbox() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(OUTBOX_DATABASE, 1);
        request.onupgradeneeded = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains(OUTBOX_STORE)) database.createObjectStore(OUTBOX_STORE, { keyPath: 'mutationId' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function outboxWrite(record) {
    if (typeof indexedDB === 'undefined') return;
    const database = await openOutbox();
    try {
        await new Promise((resolve, reject) => {
            const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
            transaction.objectStore(OUTBOX_STORE).put(record);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally { database.close(); }
}

async function outboxDelete(mutationId) {
    if (typeof indexedDB === 'undefined') return;
    const database = await openOutbox();
    try {
        await new Promise((resolve, reject) => {
            const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
            transaction.objectStore(OUTBOX_STORE).delete(mutationId);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally { database.close(); }
}

async function outboxAll() {
    if (typeof indexedDB === 'undefined') return [];
    const database = await openOutbox();
    try {
        return await new Promise((resolve, reject) => {
            const request = database.transaction(OUTBOX_STORE).objectStore(OUTBOX_STORE).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    } finally { database.close(); }
}

function enqueue(chatId, action) {
    const previous = queues.get(chatId) || Promise.resolve();
    const next = previous.then(action, action).finally(() => {
        if (queues.get(chatId) === next) queues.delete(chatId);
    });
    queues.set(chatId, next);
    return next;
}

async function post(url, body, headers) {
    const response = await fetch(url, { method: 'POST', cache: 'no-cache', headers, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(result.error || `Chat request failed with HTTP ${response.status}.`);
        error.code = result.code;
        error.status = response.status;
        error.details = result.details;
        throw error;
    }
    return result;
}

export function beginChatLoad(name = '', chatId = '') {
    replaceChatView();
    current = { chatId: String(chatId || ''), name: String(name || ''), revision: 0,
        loadToken: '', state: 'loading', conflict: null };
}

export function failChatLoad(error) {
    replaceChatView();
    current = { ...current, state: 'failed', conflict: error || null, revision: 0, loadToken: '' };
}

export function setLoadedChatIdentity(identity) {
    if (current.chatId !== String(identity?.chatId || '')) replaceChatView();
    current = {
        chatId: String(identity?.chatId || ''),
        name: String(identity?.name || ''),
        revision: Number(identity?.revision || 0),
        loadToken: String(identity?.loadToken || ''),
        state: 'loaded',
        conflict: null,
    };
    return getChatIdentity();
}

export function clearChatIdentity() {
    replaceChatView();
    current = { chatId: '', name: '', revision: 0, loadToken: '', state: 'unloaded', conflict: null };
}

export function getChatIdentity() {
    return { ...current };
}

export function ensureStableMessageIds(messages) {
    for (const message of messages || []) {
        if (!message.message_id) message.message_id = crypto.randomUUID();
    }
    return messages;
}

/** Streaming placeholders live in chat_stream_drafts, not committed chat_messages. */
export function omitStreamingPlaceholders(messages) {
    return (messages || []).filter(message => {
        if (!message?.extra?.streaming) return true;
        return Boolean(String(message.mes || '').trim());
    });
}

export async function createSqliteChat({ kind, ownerKey, name, metadata, messages, headers, activate = true,
    chatId = crypto.randomUUID(), mutationId = crypto.randomUUID(), signal }) {
    await flushStateSaves();
    signal?.throwIfAborted();
    const body = { chatId, kind, ownerKey, name, metadata, messages: ensureStableMessageIds(messages), mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/create', body, chatId, createdAt: Date.now() });
    const result = await post('/api/chats/create', body, headers);
    if (result.chatId !== chatId || typeof result.name !== 'string' || !Number.isSafeInteger(result.revision) || result.revision < 1
        || typeof result.loadToken !== 'string' || !result.loadToken) throw new Error('Chat creation could not be verified.');
    await outboxDelete(mutationId);
    if (activate && !signal?.aborted) setLoadedChatIdentity(result);
    return result;
}

export async function branchSqliteChat({ name, throughMessageId, branchMessagePayload, headers, identity = getChatIdentity() }) {
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        throw new Error('A successfully loaded source chat is required to create a branch.');
    }
    const mutationId = crypto.randomUUID();
    const targetChatId = crypto.randomUUID();
    const variants = await post('/api/chats/variants/list', { chatId: identity.chatId, messageId: throughMessageId }, headers);
    const throughVariantId = Number.isSafeInteger(branchMessagePayload?.swipe_id)
        ? variants.variants.find(variant => variant.swipeId === branchMessagePayload.swipe_id)?.variantId : variants.selectedVariantId;
    if (!throughVariantId) throw new Error('The requested branch swipe is no longer available. Reload before branching.');
    const body = { sourceChatId: identity.chatId, targetChatId, name, throughMessageId, throughVariantId, branchMessagePayload,
        expectedRevision: identity.revision, loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/branch', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/branch', body, headers);
    await outboxDelete(mutationId);
    return result;
}

/** A captured leaf patch retries one envelope; it never advances its base to a newer chat revision. */
export function createSqliteChatMetadataPatch({ patch, headers, identity = getChatIdentity(), signal = getChatViewSignal(), mutationId = crypto.randomUUID() }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
        || Object.keys(patch).some(key => ['__proto__', 'constructor', 'prototype', 'storage'].includes(key))) throw new TypeError('Explicit chat metadata fields are required.');
    return createCapturedChatCommit({ operations: [{ type: 'metadata.patch', patch }], headers, identity, signal, mutationId });
}

/** Append one immutable row; keep this captured envelope for an uncertain retry. */
export function createSqliteChatMessageAppend({ message, headers, identity = getChatIdentity(), signal = getChatViewSignal(), mutationId = crypto.randomUUID() }) {
    if (!message || typeof message !== 'object' || Array.isArray(message)
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.message_id)) {
        throw new TypeError('A message with an immutable UUID is required.');
    }
    const { message_id: messageId, ...payload } = message;
    return createCapturedChatCommit({ operations: [{ type: 'message.append', messageId, clientId: messageId, payload }],
        headers, identity, signal, mutationId, validate: result => result.createdMessageIds?.[messageId] === messageId
            && result.affectedMessageIds?.includes(messageId) });
}

function createCapturedChatCommit({ operations, headers, identity, signal, mutationId, validate = () => true }) {
    identity = { ...identity };
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || !Number.isSafeInteger(identity.revision) || identity.revision < 1) {
        throw Object.assign(new Error('A loaded chat is required to commit a chat change.'), { code: 'LOAD_TOKEN_REQUIRED' });
    }
    const body = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken, mutationId,
        operations: JSON.parse(JSON.stringify(operations)) };
    const currentView = () => !signal.aborted && current.chatId === body.chatId && current.state === 'loaded';
    let running, completed;
    return { commit() {
        if (completed) return Promise.resolve(completed);
        if (running) return running;
        running = enqueue(body.chatId, async () => {
            if (!currentView()) throw Object.assign(new Error('The chat changed before its captured commit.'), { code: 'CHAT_CHANGED' });
            if (current.revision !== body.expectedRevision) throw Object.assign(new Error('Reload the changed chat before applying this captured commit.'), { code: 'REVISION_CONFLICT', status: 409 });
            await outboxWrite({ mutationId, url: '/api/chats/commit', body, chatId: body.chatId, createdAt: Date.now() });
            try {
                const result = await post('/api/chats/commit', body, headers);
                if (result.chatId !== body.chatId || result.revision !== body.expectedRevision + 1 || typeof result.loadToken !== 'string' || !result.loadToken || !validate(result)) {
                    throw new Error('Invalid chat commit acknowledgement. Reload before editing.');
                }
                await outboxDelete(mutationId);
                const detached = !currentView() || current.revision !== body.expectedRevision;
                if (!detached) setLoadedChatIdentity({ ...identity, ...result });
                completed = { ...result, detached };
                return completed;
            } catch (error) {
                if (error.status === 409 && currentView()) current = { ...current, state: 'conflict', conflict: error };
                throw error;
            }
        }).finally(() => { running = null; });
        return running;
    } };
}

/** Metadata writes cannot delete or replace messages, including on a new empty chat. */
export async function saveSqliteChatMetadata({ metadata, headers, identity = getChatIdentity() }) {
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        const error = new Error('Chat metadata save rejected because no successfully loaded SQLite revision is active.');
        error.code = 'LOAD_TOKEN_REQUIRED';
        throw error;
    }
    const snapshot = JSON.parse(JSON.stringify(metadata));
    return enqueue(identity.chatId, async () => {
        const live = getChatIdentity();
        if (live.chatId !== identity.chatId || live.state !== 'loaded') throw new Error('The active chat changed before its metadata save began.');
        const mutationId = crypto.randomUUID();
        const body = { chatId: live.chatId, expectedRevision: live.revision, loadToken: live.loadToken, mutationId,
            operations: [{ type: 'metadata.replace', metadata: snapshot }] };
        await outboxWrite({ mutationId, url: '/api/chats/commit', body, chatId: live.chatId, createdAt: Date.now() });
        try {
            const result = await post('/api/chats/commit', body, headers);
            await outboxDelete(mutationId);
            if (current.chatId === live.chatId && current.state === 'loaded') setLoadedChatIdentity({ ...live, ...result });
            return result;
        } catch (error) {
            if (error.status === 409 && current.chatId === live.chatId) current = { ...current, state: 'conflict', conflict: error };
            throw error;
        }
    });
}

export async function saveSqliteChatSnapshot({ messages, metadata, headers, allowClear = false, signal = getChatViewSignal() }) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        const error = new Error('Chat save rejected because no successfully loaded SQLite revision is active.');
        error.code = 'LOAD_TOKEN_REQUIRED';
        throw error;
    }
    ensureStableMessageIds(messages);
    const snapshotMessages = JSON.parse(JSON.stringify(omitStreamingPlaceholders(messages)));
    const snapshotMetadata = metadata === undefined ? undefined : JSON.parse(JSON.stringify(metadata));
    return enqueue(identity.chatId, async () => {
        const live = getChatIdentity();
        if (signal.aborted || live.chatId !== identity.chatId || live.state !== 'loaded') {
            throw new Error('The active chat changed before its save began.');
        }
        const mutationId = crypto.randomUUID();
        const header = { chat_metadata: snapshotMetadata, user_name: 'unused', character_name: 'unused' };
        const body = {
            chatId: live.chatId,
            expectedRevision: live.revision,
            loadToken: live.loadToken,
            mutationId,
            chat: [header, ...snapshotMessages],
            clearConfirmation: allowClear ? 'CLEAR_CHAT' : undefined,
        };
        await outboxWrite({ mutationId, url: '/api/chats/save', body, chatId: live.chatId, createdAt: Date.now() });
        try {
            const result = await post('/api/chats/save', body, headers);
            if (result.chatId !== live.chatId || result.revision !== live.revision + 1 || typeof result.loadToken !== 'string' || !result.loadToken) {
                throw new Error('Invalid chat save acknowledgement. Reload before editing.');
            }
            await outboxDelete(mutationId);
            if (!signal.aborted && current.chatId === live.chatId && current.state === 'loaded') setLoadedChatIdentity({ ...live, ...result });
            return result;
        } catch (error) {
            if (error.status === 409 && error.code === 'CHAT_REWIND_CONFLICT') {
                // The server explicitly rejected this deletion with the loaded revision still valid.
                await outboxDelete(mutationId);
            } else if (error.status === 409 && !signal.aborted && current.chatId === live.chatId) {
                current = { ...current, state: 'conflict', conflict: error };
            }
            throw error;
        }
    });
}

export async function selectSqliteChat({ headers, identity = getChatIdentity() }) {
    const mutationId = crypto.randomUUID();
    const body = { chatId: identity.chatId, expectedRevision: identity.revision,
        loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/select', body, chatId: identity.chatId, createdAt: Date.now() });
    try {
        return await post('/api/chats/select', body, headers);
    } finally {
        // Current-chat selection is a replaceable owner preference, not chat
        // content. A later load selects the right chat again, so a rejected or
        // interrupted selection must never become a permanent recovery item.
        try { await outboxDelete(mutationId); }
        catch (error) { console.warn('Could not clear the transient chat-selection outbox record.', error); }
    }
}

/** Resolve a UI swipe slot to an immutable server variant and select it atomically. */
export async function selectSqliteMessageSwipe({ messageId, swipeId, headers }) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken) {
        throw new Error('A loaded chat is required to select a message swipe.');
    }
    return enqueue(identity.chatId, async () => {
        const live = getChatIdentity();
        if (live.chatId !== identity.chatId || live.state !== 'loaded') {
            throw new Error('The active chat changed before its swipe selection began.');
        }
        const catalog = await post('/api/chats/variants/list', { chatId: live.chatId, messageId }, headers);
        const variant = catalog.variants?.find(item => item.swipeId === swipeId);
        if (!variant) {
            const error = new Error('The selected swipe has no committed server variant. Reload the chat before trying again.');
            error.code = 'MESSAGE_VARIANT_NOT_FOUND';
            throw error;
        }
        const mutationId = crypto.randomUUID();
        const body = { chatId: live.chatId, messageId, variantId: variant.variantId,
            expectedRevision: live.revision, loadToken: live.loadToken, mutationId };
        await outboxWrite({ mutationId, url: '/api/chats/variants/select', body,
            chatId: live.chatId, createdAt: Date.now() });
        try {
            const result = await post('/api/chats/variants/select', body, headers);
            await outboxDelete(mutationId);
            if (current.chatId === live.chatId && current.state === 'loaded') {
                setLoadedChatIdentity({ ...live, ...result });
            }
            return result;
        } catch (error) {
            if (error.status === 409 && current.chatId === live.chatId) {
                current = { ...current, state: 'conflict', conflict: error };
            }
            throw error;
        }
    });
}

/** Delete a committed swipe without changing the visible snapshot before acknowledgement. */
export async function deleteSqliteMessageSwipe({ messageId, swipeId, headers }) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken) {
        throw new Error('A loaded chat is required to delete a message swipe.');
    }
    return enqueue(identity.chatId, async () => {
        const live = getChatIdentity();
        if (live.chatId !== identity.chatId || live.state !== 'loaded') {
            throw new Error('The active chat changed before swipe deletion began.');
        }
        const catalog = await post('/api/chats/variants/list', { chatId: live.chatId, messageId }, headers);
        const variant = catalog.variants?.find(item => item.swipeId === swipeId);
        if (!variant) {
            const error = new Error('This swipe has no committed server variant. Reload the chat before deleting it.');
            error.code = 'MESSAGE_VARIANT_NOT_FOUND';
            throw error;
        }
        const mutationId = crypto.randomUUID();
        const body = { chatId: live.chatId, messageId, variantId: variant.variantId,
            expectedRevision: live.revision, loadToken: live.loadToken, mutationId };
        await outboxWrite({ mutationId, url: '/api/chats/variants/delete', body,
            chatId: live.chatId, createdAt: Date.now() });
        try {
            const result = await post('/api/chats/variants/delete', body, headers);
            await outboxDelete(mutationId);
            if (current.chatId === live.chatId && current.state === 'loaded') {
                setLoadedChatIdentity({ ...live, ...result });
            }
            return result;
        } catch (error) {
            if (error.status === 409 && current.chatId === live.chatId) {
                current = { ...current, state: 'conflict', conflict: error };
            }
            throw error;
        }
    });
}

export async function renameSqliteChat({ name, headers, identity = getChatIdentity() }) {
    const mutationId = crypto.randomUUID();
    const body = { chatId: identity.chatId, name, expectedRevision: identity.revision,
        loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/rename', body, chatId: identity.chatId, createdAt: Date.now() });
    let result;
    try {
        result = await post('/api/chats/rename', body, headers);
    } catch (error) {
        if (error.code === 'CHAT_NAME_CONFLICT') await outboxDelete(mutationId);
        throw error;
    }
    await outboxDelete(mutationId);
    if (current.chatId === identity.chatId && current.revision === identity.revision) setLoadedChatIdentity({ ...identity, ...result });
    return result;
}

export async function deleteSqliteChat({ headers, identity = getChatIdentity() }) {
    const mutationId = crypto.randomUUID();
    const body = { chatId: identity.chatId, expectedRevision: identity.revision,
        loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/delete', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/delete', body, headers);
    await outboxDelete(mutationId);
    if (current.chatId === identity.chatId) clearChatIdentity();
    return result;
}

export async function reconcileChatOutbox(headers) {
    const pending = await outboxAll();
    const unresolved = [];
    for (const record of pending) {
        try {
            const status = await post('/api/chats/mutation/status', { mutationId: record.mutationId }, headers);
            if (status.committed) {
                await outboxDelete(record.mutationId);
                continue;
            }
            if (isEphemeralChatOutboxRecord(record)) {
                await outboxDelete(record.mutationId);
                continue;
            }
            const result = await post(record.url, record.body, headers);
            await outboxDelete(record.mutationId);
            if (record.chatId && current.chatId === record.chatId && result?.revision) {
                setLoadedChatIdentity({ ...current, ...result });
            }
        } catch (error) {
            if (isEphemeralChatOutboxRecord(record)) {
                await outboxDelete(record.mutationId);
                continue;
            }
            unresolved.push({
                ...record,
                conflict: error?.status === 409,
                error: {
                    message: String(error?.message || 'The pending write could not be verified.'),
                    code: String(error?.code || ''),
                    status: Number(error?.status || 0),
                    details: error?.details || null,
                },
            });
        }
    }
    return unresolved;
}

export async function discardChatOutboxMutations(records) {
    const mutationIds = [...new Set((Array.isArray(records) ? records : [])
        .map(record => typeof record === 'string' ? record : record?.mutationId)
        .filter(Boolean))];
    for (const mutationId of mutationIds) await outboxDelete(mutationId);
    return mutationIds.length;
}

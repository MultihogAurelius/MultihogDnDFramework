const OUTBOX_DATABASE = 'sillytavern-chat-outbox';
const OUTBOX_STORE = 'pending-mutations';

let current = { chatId: '', name: '', revision: 0, loadToken: '', state: 'unloaded', conflict: null };
const queues = new Map();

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
    current = { chatId: String(chatId || ''), name: String(name || ''), revision: 0,
        loadToken: '', state: 'loading', conflict: null };
}

export function failChatLoad(error) {
    current = { ...current, state: 'failed', conflict: error || null, revision: 0, loadToken: '' };
}

export function setLoadedChatIdentity(identity) {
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

export async function createSqliteChat({ kind, ownerKey, name, metadata, messages, headers, activate = true }) {
    const mutationId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const body = { chatId, kind, ownerKey, name, metadata, messages: ensureStableMessageIds(messages), mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/create', body, chatId: null, createdAt: Date.now() });
    const result = await post('/api/chats/create', body, headers);
    await outboxDelete(mutationId);
    if (activate) setLoadedChatIdentity(result);
    return result;
}

export async function branchSqliteChat({ name, throughMessageId, branchMessagePayload, headers }) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        throw new Error('A successfully loaded source chat is required to create a branch.');
    }
    const mutationId = crypto.randomUUID();
    const targetChatId = crypto.randomUUID();
    const body = { sourceChatId: identity.chatId, targetChatId, name, throughMessageId, branchMessagePayload,
        expectedRevision: identity.revision, loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/branch', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/branch', body, headers);
    await outboxDelete(mutationId);
    return result;
}

export async function startSqliteStream({ messageId, mode = 'append', payload = {}, headers }) {
    const identity = getChatIdentity();
    const mutationId = crypto.randomUUID();
    const draftId = crypto.randomUUID();
    const body = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
        mutationId, draftId, messageId, mode, payload };
    await outboxWrite({ mutationId, url: '/api/chats/stream/start', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/start', body, headers);
    await outboxDelete(mutationId);
    return result;
}

export async function checkpointSqliteStream({ draftId, expectedDraftRevision, payload, headers }) {
    const mutationId = crypto.randomUUID();
    const body = { draftId, expectedDraftRevision, payload, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/stream/checkpoint', body,
        chatId: getChatIdentity().chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/checkpoint', body, headers);
    await outboxDelete(mutationId);
    return result;
}

export async function finishSqliteStream({ draftId, expectedDraftRevision, headers }) {
    const mutationId = crypto.randomUUID();
    const body = { draftId, expectedDraftRevision, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/stream/finish', body,
        chatId: getChatIdentity().chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/finish', body, headers);
    await outboxDelete(mutationId);
    if (current.chatId === result.chatId) setLoadedChatIdentity({ ...current, ...result });
    return result;
}

export async function abortSqliteStream({ draftId, headers }) {
    const mutationId = crypto.randomUUID();
    const body = { draftId, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/stream/abort', body,
        chatId: getChatIdentity().chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/abort', body, headers);
    await outboxDelete(mutationId);
    return result;
}

export async function saveSqliteChatSnapshot({ messages, metadata, headers, allowClear = false }) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        const error = new Error('Chat save rejected because no successfully loaded SQLite revision is active.');
        error.code = 'LOAD_TOKEN_REQUIRED';
        throw error;
    }
    ensureStableMessageIds(messages);
    return enqueue(identity.chatId, async () => {
        const live = getChatIdentity();
        if (live.chatId !== identity.chatId || live.state !== 'loaded') throw new Error('The active chat changed before its save began.');
        const mutationId = crypto.randomUUID();
        const header = { chat_metadata: metadata, user_name: 'unused', character_name: 'unused' };
        const body = {
            chatId: live.chatId,
            expectedRevision: live.revision,
            loadToken: live.loadToken,
            mutationId,
            chat: [header, ...messages],
            clearConfirmation: allowClear ? 'CLEAR_CHAT' : undefined,
        };
        await outboxWrite({ mutationId, url: '/api/chats/save', body, chatId: live.chatId, createdAt: Date.now() });
        try {
            const result = await post('/api/chats/save', body, headers);
            await outboxDelete(mutationId);
            setLoadedChatIdentity({ ...live, ...result });
            return result;
        } catch (error) {
            if (error.status === 409) current = { ...current, state: 'conflict', conflict: error };
            throw error;
        }
    });
}

export async function renameSqliteChat({ name, headers, identity = getChatIdentity() }) {
    const mutationId = crypto.randomUUID();
    const body = { chatId: identity.chatId, name, expectedRevision: identity.revision,
        loadToken: identity.loadToken, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/rename', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/rename', body, headers);
    await outboxDelete(mutationId);
    if (current.chatId === identity.chatId) setLoadedChatIdentity({ ...identity, ...result });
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
            const result = await post(record.url, record.body, headers);
            await outboxDelete(record.mutationId);
            if (record.chatId && current.chatId === record.chatId && result?.revision) {
                setLoadedChatIdentity({ ...current, ...result });
            }
        } catch (error) { unresolved.push({ ...record, conflict: error?.status === 409 }); }
    }
    return unresolved;
}

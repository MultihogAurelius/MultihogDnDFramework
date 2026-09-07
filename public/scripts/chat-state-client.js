const OUTBOX_DATABASE = 'sillytavern-chat-outbox';
const OUTBOX_STORE = 'pending-mutations';

let current = { chatId: '', name: '', revision: 0, loadToken: '', state: 'unloaded', conflict: null };
const queues = new Map();
const streamCheckpoints = new Map();

export function isEphemeralChatOutboxRecord(record) {
    return record?.url === '/api/chats/select';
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

/** Streaming placeholders live in chat_stream_drafts, not committed chat_messages. */
export function omitStreamingPlaceholders(messages) {
    return (messages || []).filter(message => {
        if (!message?.extra?.streaming) return true;
        return Boolean(String(message.mes || '').trim());
    });
}

export async function createSqliteChat({ kind, ownerKey, name, metadata, messages, headers, activate = true }) {
    const mutationId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const body = { chatId, kind, ownerKey, name, metadata, messages: ensureStableMessageIds(messages), mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/create', body, chatId, createdAt: Date.now() });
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
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken || identity.revision < 1) {
        throw new Error('A successfully loaded chat is required to start a recoverable stream.');
    }
    const mutationId = crypto.randomUUID();
    const draftId = crypto.randomUUID();
    const body = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
        mutationId, draftId, messageId, mode, payload };
    await outboxWrite({ mutationId, url: '/api/chats/stream/start', body, chatId: identity.chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/start', body, headers);
    await outboxDelete(mutationId);
    streamCheckpoints.set(result.draftId, { mutationId: crypto.randomUUID(),
        expectedDraftRevision: result.draftRevision, lastSentAt: Date.now(), lastSentBytes: 0 });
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

export async function stageSqliteStreamCheckpoint({ draftId, payload, headers, force = false }) {
    const session = streamCheckpoints.get(draftId);
    if (!session) throw new Error('The recoverable stream checkpoint session is missing.');
    const bytes = new TextEncoder().encode(JSON.stringify(payload ?? null)).byteLength;
    const now = Date.now();
    const body = { draftId, expectedDraftRevision: session.expectedDraftRevision,
        payload, mutationId: session.mutationId };
    await outboxWrite({ mutationId: session.mutationId, url: '/api/chats/stream/checkpoint', body,
        chatId: getChatIdentity().chatId, createdAt: now });
    if (!force && now - session.lastSentAt < 500 && Math.abs(bytes - session.lastSentBytes) < 2048) {
        return { draftId, draftRevision: session.expectedDraftRevision, staged: true };
    }
    const result = await post('/api/chats/stream/checkpoint', body, headers);
    await outboxDelete(session.mutationId);
    streamCheckpoints.set(draftId, { mutationId: crypto.randomUUID(),
        expectedDraftRevision: result.draftRevision, lastSentAt: Date.now(), lastSentBytes: bytes });
    return result;
}

export async function finishSqliteStream({ draftId, expectedDraftRevision, headers }) {
    const session = streamCheckpoints.get(draftId);
    const revision = session?.expectedDraftRevision ?? expectedDraftRevision;
    const mutationId = crypto.randomUUID();
    const body = { draftId, expectedDraftRevision: revision, mutationId };
    await outboxWrite({ mutationId, url: '/api/chats/stream/finish', body,
        chatId: getChatIdentity().chatId, createdAt: Date.now() });
    const result = await post('/api/chats/stream/finish', body, headers);
    await outboxDelete(mutationId);
    streamCheckpoints.delete(draftId);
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
    streamCheckpoints.delete(draftId);
    return result;
}

export async function recoverSqliteDrafts({ drafts, messages, headers }) {
    const recovered = [];
    const unresolved = [];
    for (const draft of Array.isArray(drafts) ? drafts : []) {
        try {
            await finishSqliteStream({ draftId: draft.draftId,
                expectedDraftRevision: draft.revision, headers });
            const payload = { ...(draft.payload || {}), message_id: draft.messageId };
            if (draft.mode === 'append') messages.push(payload);
            else {
                const index = messages.findIndex(item => item.message_id === draft.messageId);
                if (index >= 0) messages[index] = payload;
                else messages.push(payload);
            }
            recovered.push(draft.draftId);
        } catch (error) {
            unresolved.push({ draftId: draft.draftId, error });
            break;
        }
    }
    return { recovered, unresolved };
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

export async function saveSqliteChatSnapshot({ messages, metadata, headers, allowClear = false }) {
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
        if (live.chatId !== identity.chatId || live.state !== 'loaded') throw new Error('The active chat changed before its save began.');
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
            await outboxDelete(mutationId);
            if (current.chatId === live.chatId && current.state === 'loaded') setLoadedChatIdentity({ ...live, ...result });
            return result;
        } catch (error) {
            if (error.status === 409 && current.chatId === live.chatId) current = { ...current, state: 'conflict', conflict: error };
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

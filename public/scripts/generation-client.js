import { getChatIdentity, setLoadedChatIdentity } from './chat-state-client.js';

const TERMINAL_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const EVENT_TYPES = Object.freeze([
    'generation:queued',
    'generation:streaming',
    'generation:snapshot',
    'generation:finalized',
    'generation:failed',
    'generation:error',
    'generation:awaiting-client-tool',
    'turn:barrier-satisfied',
]);

export function isTerminalGenerationStatus(status) {
    return TERMINAL_STATUSES.has(String(status || ''));
}

export function canStartServerGeneration(identity = getChatIdentity()) {
    return identity.state === 'loaded' && Boolean(identity.chatId) && Boolean(identity.loadToken)
        && Number(identity.revision) >= 1;
}

async function readJson(response) {
    return response.json().catch(() => ({}));
}

function requestError(result, status, fallback) {
    const error = new Error(result.error || fallback);
    error.code = result.code;
    error.status = status;
    error.details = result.details;
    return error;
}

async function postJson(url, body, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl(url, {
        method: 'POST',
        cache: 'no-cache',
        headers,
        body: JSON.stringify(body ?? {}),
    });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, `Request failed with HTTP ${response.status}.`);
    return result;
}

export async function resolvePreferredProfileId({ headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl('/api/multihog/profiles', { headers });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    return profiles[0]?.id || null;
}

export function applyRunSnapshotToMessages(messages, run) {
    if (!run || !Array.isArray(messages)) return messages;
    const assistantId = run.assistantMessageId;
    if (assistantId && run.draft?.payload) {
        let assistant = messages.find(message => message.message_id === assistantId);
        if (!assistant) {
            assistant = {
                message_id: assistantId,
                name: run.draft.payload.name || 'Narrator',
                is_user: false,
                is_system: false,
                mes: '',
                extra: {},
            };
            messages.push(assistant);
        }
        assistant.mes = String(run.draft.payload.mes || '');
        assistant.extra = { ...assistant.extra, ...run.draft.payload.extra, streaming: run.status === 'streaming' };
    }
    if (assistantId && (run.status === 'finalized' || run.selectedVariantId)) {
        const assistant = messages.find(message => message.message_id === assistantId);
        if (assistant) assistant.extra = { ...assistant.extra, streaming: false };
    }
    return messages;
}

function defaultEventSourceFactory(url) {
    if (typeof EventSource !== 'function') {
        throw new Error('EventSource is required to subscribe to generation events.');
    }
    return new EventSource(url);
}

export function followGenerationEvents(runId, {
    eventSourceFactory = defaultEventSourceFactory,
    lastEventId = 0,
    onEvent,
} = {}) {
    const url = Number(lastEventId) > 0
        ? `/api/generation/${runId}/events?after=${Number(lastEventId)}`
        : `/api/generation/${runId}/events`;
    const source = eventSourceFactory(url);
    let closed = false;
    const waiters = [];
    const queued = [];

    const push = (event) => {
        if (closed) return;
        onEvent?.(event);
        if (waiters.length) waiters.shift()(event);
        else queued.push(event);
    };

    const handle = (type, message) => {
        let data = message?.data;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { /* keep raw */ }
        }
        push({
            type,
            data,
            id: message?.lastEventId || message?.id || null,
        });
    };

    for (const type of EVENT_TYPES) {
        source.addEventListener?.(type, message => handle(type, message));
    }
    if (typeof source.onerror !== 'undefined') {
        source.onerror = () => {
            if (Number(source.readyState) === 2) {
                handle('generation:error', { data: '{"error":"Generation event stream failed.","code":"GENERATION_STREAM_CLOSED"}' });
            }
        };
    }

    return {
        source,
        close() {
            if (closed) return;
            closed = true;
            source.close?.();
            while (waiters.length) waiters.shift()(null);
        },
        async *events() {
            try {
                while (!closed) {
                    const event = queued.length ? queued.shift() : await new Promise(resolve => waiters.push(resolve));
                    if (!event) return;
                    yield event;
                    const status = event.data?.status;
                    if (event.type === 'generation:error') return;
                    if (event.type === 'generation:snapshot' && isTerminalGenerationStatus(status)) return;
                    if (event.type === 'generation:failed' || event.type === 'generation:finalized') {
                        if (event.type === 'generation:finalized') continue;
                        return;
                    }
                }
            } finally {
                this.close();
            }
        },
    };
}

export async function startServerGeneration({
    text,
    source = 'first-party',
    name = 'Player',
    profileId = null,
    mutationId = crypto.randomUUID(),
    headers = {},
    fetchImpl = globalThis.fetch,
    eventSourceFactory = defaultEventSourceFactory,
    onEvent,
} = {}) {
    const identity = getChatIdentity();
    if (!canStartServerGeneration(identity)) {
        const error = new Error('A successfully loaded chat is required to start server generation.');
        error.code = 'LOAD_TOKEN_REQUIRED';
        throw error;
    }
    const queued = await postJson('/api/generation/start', {
        chatId: identity.chatId,
        expectedRevision: identity.revision,
        loadToken: identity.loadToken,
        mutationId,
        profileId,
        userMessage: { name, is_user: true, mes: String(text ?? ''), extra: { source } },
    }, { headers, fetchImpl });
    if (queued.chatId === identity.chatId) setLoadedChatIdentity({ ...identity, ...queued });
    const stream = followGenerationEvents(queued.runId, { eventSourceFactory, onEvent });
    return { ...queued, ...stream };
}

export async function runServerGenerationTurn(options = {}) {
    const started = await startServerGeneration(options);
    options.view?.onQueued?.(started);
    for await (const event of started.events()) {
        options.view?.onEvent?.(event);
        if (event.type === 'generation:snapshot') {
            options.view?.onSnapshot?.(event.data);
            if (event.data?.draft) options.view?.onDraft?.(event.data.draft, event.data);
            if (isTerminalGenerationStatus(event.data?.status)) options.view?.onTerminal?.(event.data);
        }
        if (event.type === 'generation:finalized') options.view?.onFinalized?.(event.data);
        if (event.type === 'generation:failed') options.view?.onFailed?.(event.data);
        if (event.type === 'generation:awaiting-client-tool') options.view?.onClientTool?.(event.data);
        if (event.type === 'generation:error') {
            const error = new Error(event.data?.error || 'Generation event stream failed.');
            error.code = event.data?.code || 'GENERATION_ERROR';
            throw error;
        }
    }
    return started;
}

export function abortServerGeneration(runId, options = {}) {
    return postJson(`/api/generation/${runId}/abort`, {}, options);
}

export function retryServerGeneration(runId, options = {}) {
    return postJson(`/api/generation/${runId}/retry`, {}, options);
}

export function resumeServerClientTool(runId, { jobId, mutationId, toolResult, headers, fetchImpl } = {}) {
    return postJson(`/api/generation/${runId}/client-tool`, { jobId, mutationId, toolResult }, { headers, fetchImpl });
}

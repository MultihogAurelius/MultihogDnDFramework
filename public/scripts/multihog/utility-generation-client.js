import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { flushNativeSettingsSource } from '../native-settings-source.js';

import { csrfFetch, readErrorSnippet } from './csrf-request.js';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

function requestError(result, status, fallback) {
    const error = new Error(result?.error || fallback);
    error.code = result?.code;
    error.status = status;
    error.details = result?.details;
    return error;
}

async function readJson(response) {
    return response.json().catch(() => ({}));
}

async function requestJson(url, { method = 'GET', body, headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await csrfFetch(url, {
        method,
        cache: 'no-store',
        headers,
        fetchImpl,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
        const { result, snippet } = await readErrorSnippet(response);
        const base = `Request failed with HTTP ${response.status}.`;
        throw requestError(result, response.status, snippet ? `${base} ${snippet}` : base);
    }
    return readJson(response);
}

function wait(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Utility generation was aborted.', 'AbortError'));
        }, { once: true });
    });
}

export async function startUtilityGeneration({
    callerId,
    purpose,
    scope = 'global',
    chatId,
    expectedChatRevision,
    profileId,
    expectedProfileRevision,
    messages,
    tools = [],
    policy = {},
    intent,
    expectedGlobalRevision,
    expectedCampaignRevision,
    expectedTrackerRevision,
    expectedVisualRevision,
    expectedCompanionRevision,
    mutationId = crypto.randomUUID(),
    headers = {},
    fetchImpl = globalThis.fetch,
    signal,
} = {}) {
    if (scope === 'campaign' && (!chatId || !expectedChatRevision)) {
        const identity = getChatIdentity();
        if (identity.state !== 'loaded' || !identity.chatId || !identity.revision) {
            const error = new Error('A loaded SQLite chat is required for campaign utility generation.');
            error.code = 'LOAD_TOKEN_REQUIRED';
            throw error;
        }
        chatId ||= identity.chatId;
        expectedChatRevision ||= identity.revision;
    }
    const body = structuredClone({
        callerId, purpose, scope, chatId: scope === 'campaign' ? chatId : null,
        expectedChatRevision: scope === 'campaign' ? expectedChatRevision : null,
        profileId, expectedProfileRevision, messages, tools, policy, intent, expectedGlobalRevision, expectedCampaignRevision,
        expectedTrackerRevision, expectedVisualRevision, expectedCompanionRevision, mutationId,
    });
    const view = getChatIdentity(), viewSignal = getChatViewSignal();
    await flushNativeSettingsSource();
    signal?.throwIfAborted();
    if (scope === 'campaign' && view.state === 'loaded' && view.chatId === chatId
        && (viewSignal.aborted || getChatIdentity().chatId !== chatId || getChatIdentity().revision !== expectedChatRevision)) {
        throw Object.assign(new Error('The campaign changed while saving native prompt sources.'), { code: 'CHAT_CHANGED' });
    }
    return requestJson('/api/multihog/utility/start', {
        method: 'POST', headers, fetchImpl,
        body,
    });
}

export function getUtilityGeneration(runId, options = {}) {
    return requestJson(`/api/multihog/utility/${encodeURIComponent(runId)}`, options);
}

export async function getActiveCompanionGeneration(chatId, options = {}) {
    const result = await requestJson(`/api/multihog/companion/active?chatId=${encodeURIComponent(chatId)}`, options);
    return result.run;
}

export function abortUtilityGeneration(runId, options = {}) {
    return requestJson(`/api/multihog/utility/${encodeURIComponent(runId)}/abort`, {
        ...options,
        method: 'POST',
        body: { mutationId: options.mutationId || crypto.randomUUID() },
    });
}

export function retryUtilityGeneration(runId, options = {}) {
    return requestJson(`/api/multihog/utility/${encodeURIComponent(runId)}/retry`, {
        ...options,
        method: 'POST',
        body: { mutationId: options.mutationId || crypto.randomUUID() },
    });
}

export async function waitForUtilityGeneration(runId, {
    signal,
    pollIntervalMs = 150,
    headers = {},
    fetchImpl = globalThis.fetch,
} = {}) {
    while (true) {
        if (signal?.aborted) throw new DOMException('Utility generation was aborted.', 'AbortError');
        const run = await getUtilityGeneration(runId, { headers, fetchImpl });
        if (TERMINAL.has(run.status)) return run;
        await wait(Math.max(25, Number(pollIntervalMs) || 150), signal);
    }
}

export async function runUtilityGeneration(options = {}) {
    const started = await startUtilityGeneration(options);
    let abortRequested = false;
    const abort = () => {
        if (abortRequested) return;
        abortRequested = true;
        void abortUtilityGeneration(started.runId, {
            headers: options.headers,
            fetchImpl: options.fetchImpl,
        }).catch(() => {});
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    // Cancellation can arrive while the queue acknowledgement is in flight.
    if (options.signal?.aborted) abort();
    try {
        const run = await waitForUtilityGeneration(started.runId, options);
        if (run.status === 'cancelled') throw new DOMException('Utility generation was aborted.', 'AbortError');
        if (run.status === 'failed') {
            const error = new Error(run.error?.message || 'Utility generation failed.');
            error.code = run.error?.code || 'UTILITY_GENERATION_FAILED';
            error.details = run.error?.details;
            error.runId = run.id;
            throw error;
        }
        return run;
    } finally {
        options.signal?.removeEventListener('abort', abort);
    }
}

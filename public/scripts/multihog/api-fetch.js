const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_HEADER = 'x-csrf-token';
const tokenStates = new WeakMap();
let readLiveHeaders;
let setLiveToken;

export function registerCsrfTokenSource(getRequestHeaders, setToken) {
    readLiveHeaders = getRequestHeaders;
    setLiveToken = setToken;
}

function tokenState(fetchImpl) {
    if (!tokenStates.has(fetchImpl)) {
        tokenStates.set(fetchImpl, { token: '', version: 0, pending: null });
    }
    return tokenStates.get(fetchImpl);
}

export function fetchCsrfToken(fetchImpl = globalThis.fetch) {
    const state = tokenState(fetchImpl);
    state.pending ??= (async () => {
        const response = await fetchImpl('/csrf-token', { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw await responseError(response, `Could not refresh CSRF token (HTTP ${response.status}).`);
        const value = (await response.json())?.token;
        const token = typeof value === 'string' ? value.trim() : '';
        if (!token) throw new Error('The server did not return a CSRF token.');
        state.token = token;
        state.version++;
        if (fetchImpl === globalThis.fetch) setLiveToken?.(token);
        return token;
    })().finally(() => { state.pending = null; });
    return state.pending;
}

export async function readErrorSnippet(response, max = 200) {
    let text = '', result = {}, message = '';
    try {
        if (typeof response.clone === 'function') {
            text = await response.clone().text();
            try { result = JSON.parse(text) ?? {}; } catch { message = text; }
        } else {
            result = await response.json() ?? {};
        }
    } catch { /* Fall back to the HTTP status. */ }
    if (typeof result === 'string') message = result;
    else if (typeof result.error === 'string') message = result.error;
    else message = result.error?.message || result.message || message;
    const snippet = String(message)
        .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return { result, snippet: snippet.length > max ? snippet.slice(0, max) + '…' : snippet, text };
}

function isCsrfFailure(response, { result, text, snippet }) {
    return response.status === 403
        && (result.code === 'EBADCSRFTOKEN' || /csrf/i.test(text || snippet));
}

export async function responseError(response, fallback = `Request failed with HTTP ${response.status}.`, details, cause) {
    details ??= await readErrorSnippet(response);
    const { result, snippet } = details;
    return Object.assign(new Error(snippet || fallback, { cause }), {
        status: response.status,
        isCsrfError: isCsrfFailure(response, details),
        code: result.code,
        details: result.details,
    });
}

/** Same-origin fetch with one replay after a rejected CSRF token. Other HTTP responses stay available to callers. */
export async function multihogFetch(url, options = {}) {
    const { fetchImpl = globalThis.fetch, ...init } = options;
    const request = url instanceof Request ? url : null;
    const base = globalThis.location?.href ?? 'http://localhost/';
    if (new URL(request?.url ?? url, base).origin !== new URL(base).origin) return fetchImpl(url, init);

    const method = String(init.method ?? request?.method ?? 'GET').toUpperCase();
    const signal = init.signal ?? request?.signal;
    if (!MUTATING.has(method)) return fetchImpl(url, { headers: request?.headers ?? {}, ...init, method, credentials: 'same-origin' });

    const caller = new Headers(init.headers ?? request?.headers);
    const json = typeof init.body === 'string';
    const state = tokenState(fetchImpl);
    const readHeaders = () => {
        const live = readLiveHeaders?.({ omitContentType: !json }) ?? {};
        // The host's getRequestHeaders() can expose an undefined token during startup.
        return new Headers(Object.entries(live).filter(([, value]) => value != null));
    };
    const send = (input, token, body) => {
        signal?.throwIfAborted();
        const headers = readHeaders();
        for (const [key, value] of caller) headers.set(key, value);
        if (json && !headers.has('content-type')) headers.set('content-type', 'application/json');
        headers.set(CSRF_HEADER, token);
        return fetchImpl(input, { ...init, body, method, headers, credentials: 'same-origin' });
    };

    signal?.throwIfAborted();
    const liveToken = readHeaders().get(CSRF_HEADER)?.trim();
    const currentToken = fetchImpl === globalThis.fetch && setLiveToken
        ? liveToken || state.token : state.token || liveToken;
    let token = state.pending ? await state.pending : currentToken || (!readLiveHeaders && caller.get(CSRF_HEADER)?.trim());
    token ||= await fetchCsrfToken(fetchImpl);
    const version = state.version;
    const replayRequest = init.body == null ? request?.clone() : null;
    const replayBody = init.body instanceof ReadableStream ? init.body.tee() : null;
    let replayed = false;

    try {
        const response = await send(url, token, replayBody?.[0] ?? init.body);
        if (response.status !== 403) return response;
        const rejected = await readErrorSnippet(response);
        if (!isCsrfFailure(response, rejected)) return response;

        signal?.throwIfAborted();
        try {
            // A delayed 403 may arrive after another request has already refreshed this token.
            token = await (state.pending ?? (state.version === version ? fetchCsrfToken(fetchImpl) : state.token));
        } catch (error) {
            signal?.throwIfAborted();
            throw await responseError(response, 'Invalid CSRF token.', rejected, error);
        }
        signal?.throwIfAborted();
        replayed = true;
        const replay = await send(replayRequest ?? url, token, replayBody?.[1] ?? init.body);
        if (replay.status === 403) {
            const failure = await readErrorSnippet(replay);
            if (isCsrfFailure(replay, failure)) throw await responseError(replay, 'Invalid CSRF token.', failure);
        }
        return replay;
    } finally {
        if (!replayed) {
            void replayBody?.[1].cancel().catch(() => {});
            void replayRequest?.body?.cancel().catch(() => {});
        }
    }
}

export async function multihogFetchJson(url, options, errorMessage) {
    const response = await multihogFetch(url, options);
    if (!response.ok) throw await responseError(response, errorMessage?.(response.status));
    return response.json();
}

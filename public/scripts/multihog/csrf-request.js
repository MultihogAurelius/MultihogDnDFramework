// Shared CSRF-aware fetch helper for Multihog clients.
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let liveHeaders;
async function readLiveHeaders() {
    if (liveHeaders === undefined) {
        try { liveHeaders = (await import('../../script.js')).getRequestHeaders; }
        catch { liveHeaders = null; }
    }
    try { return liveHeaders?.() ?? {}; } catch { return {}; }
}

function normalize(headers) {
    if (!headers) return {};
    return headers instanceof Headers ? Object.fromEntries(headers.entries()) : { ...headers };
}

function withToken(headers, token) {
    const out = {};
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === 'x-csrf-token') continue;
        out[key] = value;
    }
    if (token) out['X-CSRF-Token'] = token;
    return out;
}

function tokenOf(headers) {
    for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === 'x-csrf-token' && value) return String(value);
    return '';
}

export async function fetchCsrfToken(fetchImpl = globalThis.fetch) {
    const response = await fetchImpl('/csrf-token', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`Could not refresh CSRF token (HTTP ${response.status}).`);
    return String((await response.json())?.token || '');
}

export async function buildRequestHeaders(method, callerHeaders, { json = true } = {}) {
    const caller = normalize(callerHeaders);
    const live = await readLiveHeaders();
    const merged = { ...live, ...caller };
    if (json && !Object.keys(merged).some(k => k.toLowerCase() === 'content-type')) merged['Content-Type'] = 'application/json';
    if (MUTATING.has(method)) {
        // The live token wins over a stale caller-supplied one.
        return withToken(merged, tokenOf(live) || tokenOf(caller));
    }
    return merged;
}

export async function readErrorSnippet(response, max = 200) {
    let text = '';
    try { text = await response.clone().text(); } catch { return { result: {}, snippet: '' }; }
    let result = {}, snippet = text;
    try {
        result = JSON.parse(text) ?? {};
        snippet = typeof result.error === 'string' ? result.error : result.error?.message || result.message || '';
    } catch { result = {}; }
    snippet = String(snippet || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return { result, snippet: snippet.length > max ? snippet.slice(0, max) + '…' : snippet };
}

function isCsrfFailure(status, snippet) {
    return status === 403 && /csrf/i.test(snippet);
}

/** fetch() with live CSRF headers, same-origin credentials and a single CSRF retry. */
export async function csrfFetch(url, { method = 'GET', headers, fetchImpl = globalThis.fetch, ...init } = {}) {
    method = String(method).toUpperCase();
    const mutating = MUTATING.has(method);
    let built = await buildRequestHeaders(method, headers);
    if (mutating && !tokenOf(built) && liveHeaders) {
        try { built = withToken(built, await fetchCsrfToken(fetchImpl)); } catch { /* server will reject with details */ }
    }
    const send = hdrs => fetchImpl(url, { ...init, method, headers: hdrs, credentials: 'same-origin' });
    let response = await send(built);
    if (mutating && response.status === 403) {
        const { snippet } = await readErrorSnippet(response);
        if (isCsrfFailure(response.status, snippet)) {
            try { response = await send(withToken(built, await fetchCsrfToken(fetchImpl))); } catch { /* keep original failure */ }
        }
    }
    return response;
}

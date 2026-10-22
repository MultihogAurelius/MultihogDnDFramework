function getLorebookRequestHeaders() {
    const requestHeaders = globalThis.SillyTavern?.getContext?.()?.getRequestHeaders;
    return typeof requestHeaders === 'function'
        ? requestHeaders()
        : { 'Content-Type': 'application/json' };
}

export async function readLorebookEntryRows(ids) {
    const requested = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))];
    if (!requested.length) return [];
    const response = await fetch('/api/worldinfo/entries/read', {
        method: 'POST',
        headers: getLorebookRequestHeaders(),
        body: JSON.stringify({ ids: requested }),
    });
    if (!response.ok) throw new Error(`Lorebook entry read failed (HTTP ${response.status}).`);
    const result = await response.json();
    return Array.isArray(result?.entries) ? result.entries : [];
}

export async function readLorebookEntryMap(ids) {
    return new Map((await readLorebookEntryRows(ids)).map(row => [row.id, row]));
}

async function postLorebookHistory(action, request) {
    const response = await fetch(`/api/worldinfo/history/${action}`, {
        method: 'POST',
        headers: getLorebookRequestHeaders(),
        body: JSON.stringify(request),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || `Lorebook history ${action} failed (HTTP ${response.status}).`),
        { code: result.code, status: response.status, details: result.details });
    return result;
}

export const listLorebookHistory = scopeId => postLorebookHistory('list', { scopeId });
export const undoLorebookHistory = request => postLorebookHistory('undo', request);
export const redoLorebookHistory = request => postLorebookHistory('redo', request);
export const clearLorebookHistory = request => postLorebookHistory('clear', request);

export async function commitLorebookScopeState(scopeId, scopeState, expectedRevision) {
    const response = await fetch('/api/worldinfo/scope/save', {
        method: 'POST',
        headers: getLorebookRequestHeaders(),
        body: JSON.stringify({
            scopeId: String(scopeId || 'global'),
            mutationId: globalThis.crypto?.randomUUID?.() || `scope-${Date.now()}-${Math.random()}`,
            expectedRevision,
            scopeState,
        }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Lorebook scope commit failed (HTTP ${response.status}).`);
    return result;
}

export async function deleteLorebookScope(scopeId) {
    const response = await fetch('/api/worldinfo/scope/delete', {
        method: 'POST', headers: getLorebookRequestHeaders(), body: JSON.stringify({ scopeId }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Lorebook scope delete failed (HTTP ${response.status}).`);
    return result;
}

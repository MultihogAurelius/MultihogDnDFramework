import { multihogFetch } from '../../../../multihog/api-fetch.js';
import { getRequestHeaders } from '../../../../../script.js';

export async function readLorebookEntryRows(ids) {
    const requested = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))];
    if (!requested.length) return [];
    const response = await multihogFetch('/api/worldinfo/entries/read', {
        method: 'POST',
        headers: getRequestHeaders(),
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
    const response = await multihogFetch(`/api/worldinfo/history/${action}`, {
        method: 'POST',
        headers: getRequestHeaders(),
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


export async function deleteLorebookScope(scopeId) {
    const response = await multihogFetch('/api/worldinfo/scope/delete', {
        method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ scopeId }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Lorebook scope delete failed (HTTP ${response.status}).`);
    return result;
}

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

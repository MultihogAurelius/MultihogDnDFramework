/**
 * Pure helpers for Branch Campaign partition copy (no SillyTavern I/O).
 */

/**
 * Remap a `book::uid` (or bare book) key using a book rename map.
 * @param {string} key
 * @param {Record<string, string>} bookRenameMap
 */
export function remapBookKeyedKey(key, bookRenameMap, entryIdMap = {}) {
    const k = String(key || '');
    if (entryIdMap?.[k]) return entryIdMap[k];
    if (!bookRenameMap || !Object.keys(bookRenameMap).length) return k;
    const idx = k.indexOf('::');
    if (idx < 0) return bookRenameMap[k] || k;
    const book = k.slice(0, idx);
    const rest = k.slice(idx);
    const newBook = bookRenameMap[book];
    return newBook ? newBook + rest : k;
}

/**
 * Remap `book::uid` style keys using a book rename map.
 * @param {string[]} list
 * @param {Record<string, string>} bookRenameMap
 */
export function remapBookKeyedList(list, bookRenameMap, entryIdMap = {}) {
    if (!Array.isArray(list)) return [];
    return list.map((k) => remapBookKeyedKey(k, bookRenameMap, entryIdMap));
}

/**
 * Remap a `book::uid`-keyed object (relationship values/log) onto cloned book names.
 * @param {Record<string, any>|null|undefined} map
 * @param {Record<string, string>} bookRenameMap
 */
export function remapBookKeyedMap(map, bookRenameMap, entryIdMap = {}) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    const out = {};
    for (const [k, v] of Object.entries(map)) {
        out[remapBookKeyedKey(k, bookRenameMap, entryIdMap)] = JSON.parse(JSON.stringify(v));
    }
    return out;
}

/**
 * @param {any[]} log
 * @param {Record<string, string>} bookRenameMap
 */
function remapRouterLog(log, bookRenameMap, entryIdMap = {}) {
    if (!Array.isArray(log) || !bookRenameMap || !Object.keys(bookRenameMap).length) {
        return Array.isArray(log) ? JSON.parse(JSON.stringify(log)) : [];
    }
    const keyFields = ['activate', 'deactivate', 'record', 'delete', 'rewrite', 'consolidate', 'rename'];
    return log.map((entry) => {
        const copy = { ...entry };
        for (const f of keyFields) {
            if (Array.isArray(copy[f])) copy[f] = remapBookKeyedList(copy[f], bookRenameMap, entryIdMap);
        }
        return copy;
    });
}

/**
 * Clone one SQLite campaign document while remapping cloned lore references.
 * Never mutates the source document.
 * @param {object} source
 * @param {string} newPrefix
 * @param {Record<string, string>} bookRenameMap
 */
export function cloneCampaignDocument(source, newPrefix, bookRenameMap = {}, entryIdMap = {}, lorebookScopeId = '') {
    if (!source || typeof source !== 'object') throw new Error('No Multihog campaign document was available to clone.');
    const copy = JSON.parse(JSON.stringify(source));
    if (newPrefix) copy.routerCampaignPrefix = newPrefix;

    if (Array.isArray(copy.campaignBooks) && Object.keys(bookRenameMap).length) {
        copy.campaignBooks = copy.campaignBooks.map((n) => bookRenameMap[n] || n);
    }
    copy.activeRouterKeys = remapBookKeyedList(copy.activeRouterKeys, bookRenameMap, entryIdMap);
    copy.activeWorldKeys = remapBookKeyedList(copy.activeWorldKeys, bookRenameMap, entryIdMap);
    copy.keywordActivatedKeys = remapBookKeyedList(copy.keywordActivatedKeys, bookRenameMap, entryIdMap);
    copy.pinnedRouterKeys = remapBookKeyedList(copy.pinnedRouterKeys, bookRenameMap, entryIdMap);
    copy.routerLog = remapRouterLog(copy.routerLog, bookRenameMap, entryIdMap);

    // Relationship stats are keyed by Book::UID. Cloned lorebooks get new names, so
    // the maps must follow the rename or the branch renders every NPC at 0/0.
    const relValuesSource = copy.npcRelationshipValues || {};
    const relLogSource = copy.npcRelationshipLog || {};
    copy.npcRelationshipValues = remapBookKeyedMap(relValuesSource, bookRenameMap, entryIdMap);
    copy.npcRelationshipLog = remapBookKeyedMap(relLogSource, bookRenameMap, entryIdMap);
    copy.lorebookScopeId = lorebookScopeId || `scope-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    return copy;
}

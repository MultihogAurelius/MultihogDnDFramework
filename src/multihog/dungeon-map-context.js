/**
 * Node-safe dungeon map load/commit. Does not import router.js or the browser
 * lore APIs; Locations books are read and written through LorebookRepository.
 */

import {
    applyDungeonMapTransaction,
    buildDungeonSitesFromLocationEntries,
    DUNGEON_MAP_OPERATION_IDS_KEY,
    extractDungeonMapSection,
    findLatestDungeonLocation,
    listMappedSiteDocuments,
    locationContainsSiteRoot,
    normalizeDungeonLabel,
    parseDungeonMapDocument,
    replaceDungeonMapSection,
    resolveActiveDungeonSite,
    serializeDungeonMapDocument,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { getEntryReference } from '../../public/scripts/extensions/multihog/src/state/lorebook-identifiers.js';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

export function campaignLocationsBookName(prefix) {
    const value = text(prefix);
    return value ? `${value}_Locations` : '';
}

function findBook(lore, wantedName) {
    const wanted = text(wantedName).toLowerCase();
    if (!wanted) return null;
    const listed = lore.listBooks().find(book => String(book.name || '').toLowerCase() === wanted);
    if (!listed) return null;
    const data = lore.getBook(listed.name);
    return data ? { name: listed.name, revision: Number(listed.revision), data } : null;
}

function entryUid(book, entryId) {
    for (const [uid, entry] of Object.entries(asObject(book?.entries))) {
        if (getEntryReference(book.name || '', uid, entry) === entryId) return String(uid);
    }
    return '';
}

function siteContext(bookName, book, site, currentLocation, extra = {}) {
    const uid = String(site.uid ?? entryUid({ ...book, name: bookName }, site.entryId));
    const rootEntry = book.entries?.[uid] || book.entries?.[Number(uid)];
    const mapBody = extractDungeonMapSection(rootEntry?.content);
    if (!rootEntry || !mapBody) return null;
    return {
        prefix: extra.prefix || '',
        bookName,
        uid,
        entryId: site.entryId,
        siteRoot: site.siteRoot,
        currentLocation,
        document: site.document || parseDungeonMapDocument(mapBody, site.siteRoot).document,
        books: { [bookName]: book },
        ...extra,
    };
}

/**
 * Load the campaign Locations book and the mapped site for occupancy.
 * `siteRoot` selects an explicit map (exit / inspector); otherwise the
 * narrator footer chooses the active site.
 */
export function loadDungeonMapContext({ lore, chats, run, settings, siteRoot = '' }) {
    if (!lore) return { skipped: 'no_active_map' };
    const prefix = text(settings?.routerCampaignPrefix);
    const wanted = campaignLocationsBookName(prefix);
    const loaded = findBook(lore, wanted);
    if (!loaded?.data?.entries) return { skipped: 'no_active_map' };
    const messages = chats?.getChat?.(run.chatId)?.messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    const requested = text(siteRoot);
    if (requested) {
        const site = listMappedSiteDocuments(loaded.data.entries, loaded.name)
            .find(item => normalizeDungeonLabel(item.siteRoot) === normalizeDungeonLabel(requested));
        if (!site) return { skipped: 'no_such_map' };
        const context = siteContext(loaded.name, loaded.data, site, currentLocation, {
            prefix,
            bookRevision: loaded.revision,
            isActiveSite: Boolean(currentLocation && locationContainsSiteRoot(currentLocation, site.siteRoot)),
        });
        return context || { skipped: 'no_such_map' };
    }
    if (!currentLocation) return { skipped: 'no_active_map' };
    const state = { version: 3, sites: buildDungeonSitesFromLocationEntries(loaded.data.entries, loaded.name) };
    const site = resolveActiveDungeonSite(state, currentLocation);
    if (!site?.entryId) return { skipped: 'no_active_map' };
    const uid = entryUid({ ...loaded.data, name: loaded.name }, site.entryId);
    const context = siteContext(loaded.name, loaded.data, { ...site, uid }, currentLocation, {
        prefix,
        bookRevision: loaded.revision,
        isActiveSite: true,
    });
    return context || { skipped: 'no_active_map' };
}

function mapTransactionSignature(value) {
    const canonicalize = item => {
        if (Array.isArray(item)) return item.map(canonicalize);
        if (item && typeof item === 'object') {
            return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonicalize(item[key])]));
        }
        return item;
    };
    const source = JSON.stringify(canonicalize(value));
    let hash = 0x811c9dc5;
    for (let index = 0; index < source.length; index++) {
        hash ^= source.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Apply a validated occupancy transaction onto the Locations book through
 * the lore repository. Child chronicle rows are appended onto existing
 * matching entries; new children are not created in this slice.
 */
export function commitDungeonMapTransaction({
    lore,
    context,
    transaction,
    currentTime = '',
    scopeId = '',
}) {
    if (!context?.bookName) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_NOT_ACTIVE', path: 'map', hint: 'No mapped site is currently active.' }],
        };
    }
    const fresh = lore.getBook(context.bookName);
    const rootEntry = fresh?.entries?.[context.uid] || fresh?.entries?.[Number(context.uid)];
    if (!fresh?.entries || !rootEntry) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_ENTRY_MISSING', path: 'map', hint: 'The mapped root was removed during this pass.' }],
        };
    }
    const mapBody = extractDungeonMapSection(rootEntry.content);
    const parsed = parseDungeonMapDocument(mapBody, context.siteRoot);
    if (!parsed?.document) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_CONTEXT_CHANGED', path: 'map', hint: 'The mapped site could not be reloaded.' }],
        };
    }
    const priorOperations = Array.isArray(rootEntry.extensions?.[DUNGEON_MAP_OPERATION_IDS_KEY])
        ? rootEntry.extensions[DUNGEON_MAP_OPERATION_IDS_KEY]
        : [];
    const operationId = text(transaction?.operation_id);
    const signature = mapTransactionSignature(transaction);
    const priorOperation = priorOperations.find(item => (typeof item === 'string' ? item : item?.id) === operationId);
    if (operationId && priorOperation) {
        if (typeof priorOperation === 'string' || priorOperation.signature === signature) {
            return { ok: true, alreadyApplied: true, operationId, createdAssets: [], createdAreas: [], chronicles: [] };
        }
        return {
            ok: false,
            retryable: true,
            errors: [{
                code: 'OPERATION_ID_CONFLICT',
                path: 'map.operation_id',
                hint: 'This ID already belongs to a different successful transaction.',
            }],
        };
    }
    const applied = applyDungeonMapTransaction(parsed.document, transaction, { currentTime });
    if (!applied.ok) return applied;
    rootEntry.content = replaceDungeonMapSection(rootEntry.content, serializeDungeonMapDocument(applied.document));
    rootEntry.extensions = asObject(rootEntry.extensions);
    rootEntry.extensions[DUNGEON_MAP_OPERATION_IDS_KEY] = [
        ...priorOperations,
        { id: applied.operationId, signature },
    ].slice(-100);
    lore.replaceBook(context.bookName, fresh, {
        expectedRevision: lore.getBookRevision(context.bookName),
        scopeId: String(scopeId || ''),
    });
    return { ok: true, alreadyApplied: false, operationId: applied.operationId, createdAssets: applied.createdAssets || [], createdAreas: applied.createdAreas || [], chronicles: applied.chronicles || [] };
}

/**
 * Node-safe dungeon map load/commit. Does not import router.js or the browser
 * lore APIs; Locations books are read and written through LorebookRepository.
 */

import {
    applyDungeonMapTransaction,
    DUNGEON_MAP_OPERATION_IDS_KEY,
    extractDungeonMapSection,
    findLatestDungeonLocation,
    listMappedSiteDocuments,
    locationContainsSiteRoot,
    normalizeDungeonLabel,
    parseDungeonMapDocument,
    replaceDungeonMapSection,
    serializeDungeonMapDocument,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { MultihogStateError } from './errors.js';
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
export function loadDungeonMapContext({ lore, chats, run, settings, siteRoot = '', siteId = '' }) {
    if (!lore) return { skipped: 'no_active_map' };
    const messages = chats?.getChat?.(run.chatId)?.messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    const requested = text(siteRoot);
    if (!siteId && !requested && !currentLocation) return { skipped: 'no_active_map' };
    const candidates = [];
    for (const bookName of lore.listScopeBooks(settings?.lorebookScopeId || run.chatId)) {
        const book = lore.getBook(bookName);
        if (!book?.entries) continue;
        const sites = listMappedSiteDocuments(book.entries, bookName);
        const matches = siteId ? sites.filter(site => site.entryId === siteId)
            : requested ? sites.filter(site => normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(requested))
            : sites.filter(site => locationContainsSiteRoot(currentLocation, site.siteRoot));
        for (const site of matches) {
            const context = siteContext(bookName, book, site, currentLocation, {
                prefix: text(settings?.routerCampaignPrefix), bookRevision: lore.getBookRevision(bookName),
                isActiveSite: Boolean(currentLocation && locationContainsSiteRoot(currentLocation, site.siteRoot)),
            });
            if (context) candidates.push(context);
        }
    }
    // Nested sites are selected by the most specific canonical breadcrumb.
    candidates.sort((a, b) => normalizeDungeonLabel(b.siteRoot).length - normalizeDungeonLabel(a.siteRoot).length);
    const chosen = candidates[0];
    if (chosen && candidates.some((item, i) => i > 0 && normalizeDungeonLabel(item.siteRoot) === normalizeDungeonLabel(chosen.siteRoot))) {
        throw new MultihogStateError('More than one scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
    }
    return chosen || { skipped: requested || siteId ? 'no_such_map' : 'no_active_map' };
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
 * Validate occupancy against the inspected book revision and prepare only
 * affected entry fields. No database or projection writes occur here.
 */
export function prepareDungeonMapTransaction({
    lore,
    context,
    transaction,
    currentTime = '',
    frozenAreaIds = [],
}) {
    if (!context?.bookName) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_NOT_ACTIVE', path: 'map', hint: 'No mapped site is currently active.' }],
        };
    }
    const fresh = lore.getBook(context.bookName);
    const bookRevision = lore.getBookRevision(context.bookName);
    if (Number.isInteger(context.bookRevision) && context.bookRevision !== bookRevision) {
        return { ok: false, retryable: false, errors: [{ code: 'REVISION_CONFLICT', path: 'map',
            hint: 'The mapped book changed while the model was running.' }] };
    }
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
    const applied = applyDungeonMapTransaction(parsed.document, transaction, { currentTime, frozenAreaIds });
    if (!applied.ok) return applied;
    rootEntry.content = replaceDungeonMapSection(rootEntry.content, serializeDungeonMapDocument(applied.document));
    rootEntry.extensions = asObject(rootEntry.extensions);
    rootEntry.extensions[DUNGEON_MAP_OPERATION_IDS_KEY] = [
        ...priorOperations,
        { id: applied.operationId, signature },
    ].slice(-100);
    const id = getEntryReference(context.bookName, context.uid, rootEntry);
    return { ok: true, alreadyApplied: false, operationId: applied.operationId,
        operations: [{ op: 'replace', id, content: rootEntry.content }, { op: 'patch', id, extensions: rootEntry.extensions }],
        expectedBookRevisions: { [context.bookName]: bookRevision },
        createdAssets: applied.createdAssets || [], createdAreas: applied.createdAreas || [], chronicles: applied.chronicles || [] };
}

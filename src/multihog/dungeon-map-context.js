/**
 * Node-safe dungeon map load/commit. Does not import router.js or the browser
 * lore APIs; Locations books are read and written through LorebookRepository.
 */

import {
    applyDungeonMapTransaction,
    findLatestDungeonLocation,
    locationContainsSiteRoot,
    normalizeDungeonLabel,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { MultihogStateError } from './errors.js';

function text(value) {
    return String(value || '').trim();
}

export function campaignLocationsBookName(prefix) {
    const value = text(prefix);
    return value ? `${value}_Locations` : '';
}

function siteContext(site, currentLocation, extra = {}) {
    return {
        prefix: extra.prefix || '',
        bookName: site.book,
        uid: String(site.uid),
        entryId: site.entryId,
        siteRoot: site.document.site || site.siteRoot || site.label,
        currentLocation,
        document: site.document,
        bookRevision: site.bookRevision,
        ...extra,
    };
}

/**
 * Load the mapped site from relational map storage for occupancy.
 * `siteRoot` or `siteId` selects an explicit map (exit / inspector); otherwise
 * the narrator footer chooses the active site.
 */
export function loadDungeonMapContext({ lore, chats, run, settings, siteRoot = '', siteId = '' }) {
    if (!lore) return { skipped: 'no_active_map' };
    const messages = chats?.getChat?.(run.chatId)?.messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    const requested = text(siteRoot);
    if (!siteId && !requested && !currentLocation) return { skipped: 'no_active_map' };
    const scopeId = settings?.lorebookScopeId || run.chatId;
    const sites = lore.listMaps({ scopeId }).map(site => ({
        ...site,
        siteRoot: site.document.site || site.label,
    }));
    const matches = siteId
        ? sites.filter(site => site.entryId === siteId)
        : requested
            ? sites.filter(site => normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(requested))
            : sites.filter(site => locationContainsSiteRoot(currentLocation, site.siteRoot));
    const candidates = matches.map(site => siteContext(site, currentLocation, {
        prefix: text(settings?.routerCampaignPrefix),
        isActiveSite: Boolean(currentLocation && locationContainsSiteRoot(currentLocation, site.siteRoot)),
    }));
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
    if (!context?.entryId) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_NOT_ACTIVE', path: 'map', hint: 'No mapped site is currently active.' }],
        };
    }
    const fresh = lore.getMap(context.entryId);
    if (!fresh) {
        return {
            ok: false,
            retryable: false,
            errors: [{ code: 'MAP_ENTRY_MISSING', path: 'map', hint: 'The mapped root was removed during this pass.' }],
        };
    }
    if (Number.isInteger(context.bookRevision) && context.bookRevision !== fresh.bookRevision) {
        return { ok: false, retryable: false, errors: [{ code: 'REVISION_CONFLICT', path: 'map',
            hint: 'The mapped book changed while the model was running.' }] };
    }
    const priorOperations = Array.isArray(fresh.operationIds) ? fresh.operationIds : [];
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
    const applied = applyDungeonMapTransaction(fresh.document, transaction, { currentTime, frozenAreaIds });
    if (!applied.ok) return applied;
    const operationIds = [
        ...priorOperations,
        { id: applied.operationId, signature },
    ].slice(-100);
    return {
        ok: true,
        alreadyApplied: false,
        operationId: applied.operationId,
        operations: [{ op: 'setMap', id: context.entryId, document: applied.document, operationIds }],
        expectedBookRevisions: { [fresh.book]: fresh.bookRevision },
        createdAssets: applied.createdAssets || [],
        createdAreas: applied.createdAreas || [],
        chronicles: applied.chronicles || [],
    };
}

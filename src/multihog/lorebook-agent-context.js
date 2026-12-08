import { isSkeletonEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';
import { extractCharacterBlock } from '../../public/scripts/extensions/multihog/src/state/router-utils.js';
import { getNpcRelationshipMax } from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';
import { isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import { findLatestDungeonLocation, listMappedSiteDocuments, normalizeDungeonLabel, normalizeMapSiteKind, pickActiveSiteForLocation }
    from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { formatEntityBody } from '../lorebooks/entity-fields.js';
import { MultihogStateError } from './errors.js';

export const visibleLorebookCatalog = catalog => catalog.filter(row => !isSkeletonEntry(row));

export function lorebookVisibleContent(content, fields = null) {
    return formatEntityBody(fields || [], content);
}

export function scopedActiveLoreIds(scope, catalog) {
    const known = new Set(catalog.map(row => row.id));
    return [...new Set(['activeRouterKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']
        .flatMap(key => scope[key] || []))].filter(id => known.has(id));
}

function entryBlock(row, settings, newly, pinned) {
    let block = `### [${newly ? 'NEWLY ACTIVATED' : 'ACTIVE'}] ${row.path || row.entry.comment || row.id}${pinned ? ' [PINNED]' : ''}\nID: ${row.id}\nContent: ${lorebookVisibleContent(row.entry.content, row.fields)}`;
    const rel = settings.npcRelationshipBars && settings.npcRelationshipValues?.[row.id];
    if (rel) block += `\n[Current Relations: Friendship ${Number(rel.friendship) || 0}, Affection ${Number(rel.affection) || 0}; range ±${getNpcRelationshipMax(settings)}. Reference only: this Agent cannot award ongoing relationship changes.]`;
    return block;
}

/** Read full bodies only for the scoped active pool; no inactive-book snapshot or seed stamp. */
export function composeLorebookAgentContext({ lore, catalog, scope, settings, messages }) {
    const activeIds = scopedActiveLoreIds(scope, catalog);
    const rows = lore.readEntries(activeIds);
    const pinned = new Set(scope.pinnedRouterKeys || []);
    const newly = new Set(scope.keywordActivatedKeys || []);
    const currentLocation = findLatestDungeonLocation(messages);
    const mappedById = typeof lore.getMap === 'function'
        ? new Map(rows.filter(row => String(row.category).toUpperCase() === 'LOC')
            .map(row => [row.id, lore.getMap(row.id)]).filter(([, map]) => map?.document))
        : null;
    const sites = isLocationMappingEnabled(settings) ? rows.flatMap(row => {
        if (String(row.category).toUpperCase() !== 'LOC') return [];
        const stored = mappedById?.get(row.id);
        if (stored) {
            return [{
                uid: row.entry.uid,
                entryId: row.id,
                siteRoot: stored.document.site || row.path || row.entry.comment || row.id,
                kind: normalizeMapSiteKind(stored.document.kind),
                document: stored.document,
            }];
        }
        return listMappedSiteDocuments({ [row.entry.uid]: row.entry }, row.book).map(site => ({ ...site, entryId: row.id }));
    }) : [];
    const currentSite = pickActiveSiteForLocation(sites, currentLocation);
    if (currentSite && sites.filter(site => normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(currentSite.siteRoot)).length > 1) {
        throw new MultihogStateError('More than one active scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
    }
    const mappedNote = currentSite ? `## MAPPED SITE\nThe party is inside mapped site "${currentSite.siteRoot}" (${currentSite.entryId}). Map occupancy is maintained by the Map Updater. Never emit MAP blocks, map commands or private occupancy in lore. This active root does not consume an activation slot.` : '';
    const character = extractCharacterBlock(settings.currentMemo);
    const quests = String(settings.currentMemo || '').match(/\[QUESTS\][\s\S]*?\[\/QUESTS\]/i)?.[0] || 'None.';
    const time = String(settings.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1]?.trim() || 'Unknown';
    return {
        activeIds,
        unpinnedCount: activeIds.filter(id => !pinned.has(id) && id !== currentSite?.entryId).length,
        activeMemory: rows.filter(row => !newly.has(row.id)).map(row => entryBlock(row, settings, false, pinned.has(row.id))).join('\n\n'),
        newlyActivated: rows.filter(row => newly.has(row.id)).map(row => entryBlock(row, settings, true, pinned.has(row.id))).join('\n\n'),
        context: [
            `## CURRENT LOCATION\n${currentLocation || 'Unknown'}\nParsed from the narrator status footer and may lag. If the latest narration clearly entered a named interior (chapel, inn, shop, house, alley) that this line omitted, treat the narration as authoritative — do not wait for the footer.`,
            `## CURRENT TIME\n${time}`,
            mappedNote,
            `## ACTIVE QUESTS\n${quests}`,
            character && `## PLAYER CHARACTER SHEET (committed reference)\nUse this current mechanical sheet as ground truth for equipped gear; it does not authorize editing player-owned identity fields.\n${character}`,
        ].filter(Boolean).join('\n\n'),
    };
}

/** Explicit body search uses FTS candidates, but observations and matches exclude private map data. */
export function searchLorebookVisibleBodies(lore, catalog, query) {
    const bookNames = [...new Set(catalog.map(row => row.book))];
    const byId = new Map(catalog.map(row => [row.id, row]));
    const candidates = lore.searchEntries(query, { bookNames, limit: 100 }).filter(row => byId.has(row.id));
    const fold = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    const tokens = fold(query).match(/[\p{L}\p{N}_]+/gu) || [];
    const literal = query.trim().length < 3 || /[^\p{L}\p{N}_\s-]/u.test(query);
    return lore.readEntries(candidates.map(row => row.id)).flatMap(row => {
        const content = lorebookVisibleContent(row.entry.content, row.fields);
        const metadata = byId.get(row.id);
        const haystack = fold(`${row.id}\n${metadata.label}\n${(metadata.keys || []).join(' ')}\n${content}`);
        const words = haystack.match(/[\p{L}\p{N}_]+/gu) || [];
        const matched = literal ? haystack.includes(fold(query.trim())) : tokens.length && tokens.every(token => words.some(word => word.startsWith(token)));
        return matched ? [{ id: row.id, label: metadata.label, excerpt: content.slice(0, 240) }] : [];
    }).slice(0, 20);
}

import { buildDungeonSitesFromLocationEntries, extractDungeonMapSection, getDungeonMapAttachment, listMappedSiteDocuments,
    normalizeDungeonLabel, parseDungeonMapDocument, resolveActiveDungeonSite } from '../../dungeon-reality.js';
import { resolveLorebookEntry } from './lorebook-identifiers.js';

/** Books must already be selected by the repository's immutable scope association. */
export function collectScopedMappedSites(books) {
    const sites = {};
    const seen = new Set();
    for (const [bookName, book] of Object.entries(books || {})) {
        for (const entry of Object.values(book?.entries || {})) {
            const attachment = getDungeonMapAttachment(entry);
            if (!attachment) continue;
            const label = entry.comment || attachment.siteRoot;
            const key = normalizeDungeonLabel(label);
            if (seen.has(key)) throw new Error(`Ambiguous mapped site "${label}" in this campaign. Select or rename its record explicitly.`);
            seen.add(key);
        }
        for (const [key, site] of Object.entries(buildDungeonSitesFromLocationEntries(book?.entries, bookName))) {
            if (sites[key]) throw new Error(`Ambiguous mapped site "${site.siteRoot}" in this campaign. Select or rename its record explicitly.`);
            sites[key] = site;
        }
    }
    return sites;
}

export function resolveScopedActiveMap(books, currentLocation) {
    if (!currentLocation) return null;
    const site = resolveActiveDungeonSite({ version: 3, sites: collectScopedMappedSites(books) }, currentLocation);
    if (!site?.entryId) return null;
    const row = resolveLorebookEntry(site.entryId, books, { allowLabel: false });
    const body = extractDungeonMapSection(row?.entry?.content);
    if (!row || !body) return null;
    return { bookName: row.bookName, uid: row.uid, entryId: site.entryId, siteRoot: site.siteRoot,
        currentLocation, document: parseDungeonMapDocument(body, site.siteRoot).document };
}

export function listScopedMappedDocuments(books) {
    collectScopedMappedSites(books); // Never choose the first of ambiguous roots.
    return Object.entries(books || {}).flatMap(([bookName, book]) =>
        listMappedSiteDocuments(book?.entries, bookName).map(site => ({ ...site, bookName })));
}

export function findScopedMappedSite(books, siteRoot) {
    const wanted = normalizeDungeonLabel(siteRoot);
    return listScopedMappedDocuments(books).find(site => normalizeDungeonLabel(site.siteRoot) === wanted) || null;
}

/** A multi-entry hosting edit remains one atomic book edit; never guess across books. */
export function selectScopedMapBook(books, siteRoot, references = []) {
    const targets = new Set();
    for (const reference of references.filter(Boolean)) {
        const row = resolveLorebookEntry(reference, books, { allowLabel: false });
        if (!row) throw new Error('A mapped entry no longer exists in this campaign.');
        targets.add(row.bookName);
    }
    const roots = Object.entries(books || {}).flatMap(([bookName, book]) =>
        Object.values(book.entries || {}).filter(entry => normalizeDungeonLabel(entry.comment) === normalizeDungeonLabel(siteRoot))
            .map(() => bookName));
    if (roots.length > 1) throw new Error(`Ambiguous Location root "${siteRoot}". Select its immutable entry ID explicitly.`);
    roots.forEach(name => targets.add(name));
    if (targets.size > 1) throw new Error('Map hosting across separate books requires an atomic cross-book operation. Nothing was changed.');
    if (targets.size) return [...targets][0];
    const candidates = Object.entries(books || {}).filter(([, book]) => Object.values(book.entries || {}).some(entry =>
        entry.extensions?.rpgCategory === 'LOC' || extractDungeonMapSection(entry.content)));
    return candidates.length === 1 ? candidates[0][0] : null;
}

/**
 * Node-safe Map Architect persist. Creates or reuses a Locations root and
 * optional host SUB* gateway through LorebookRepository. Does not import router.js.
 */

import crypto from 'node:crypto';
import {
    applyMappedSiteLocationCore,
    attachDungeonMapToLocationEntry,
    buildDungeonSitesFromLocationEntries,
    dungeonSiteRootsMatch,
    getDungeonMapAttachment,
    mappedSiteBoilerplateCore,
    normalizeDungeonLabel,
    normalizeMapSiteKind,
    parseDungeonMapDocument,
    replaceDungeonMapSection,
    serializeDungeonMapDocument,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import {
    buildHostedPeerSitePath,
    ensureHostCoreMirror,
    MAX_HOSTED_MAP_DEPTH,
    promoteHostedPeerAsset,
    reparentHostedLocationEntries,
    stampHostedPeerDocument,
} from '../../public/scripts/extensions/multihog/map-hosting.js';
import { getEntryReference } from '../../public/scripts/extensions/multihog/src/state/lorebook-identifiers.js';
import { MultihogStateError } from './errors.js';
import { campaignLocationsBookName } from './dungeon-map-context.js';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function emptyLocationsBook(bookName) {
    return {
        name: bookName,
        scan_depth: 4,
        token_budget: 400,
        recursive: false,
        extensions: {},
        entries: {},
    };
}

function locationKeysForNewRoot(site, extra = []) {
    return [...new Set([site, ...extra].map(value => text(value)).filter(Boolean))].slice(0, 6);
}

function findEntryByReference(bookName, entries, entryId) {
    const wanted = text(entryId);
    if (!wanted) return null;
    for (const [uid, entry] of Object.entries(entries || {})) {
        if (getEntryReference(bookName, uid, entry) === wanted) return { uid, entry };
    }
    return null;
}

function findArchitectMapEntry(entries, canonicalSite, requestedSite, hostContext) {
    const rows = Object.values(entries || {});
    const mapped = rows.filter(entry => getDungeonMapAttachment(entry));
    const canonical = mapped.find(entry => {
        const attachment = getDungeonMapAttachment(entry);
        return dungeonSiteRootsMatch(attachment.siteRoot, canonicalSite);
    });
    if (canonical) return canonical;
    if (hostContext) {
        const compatibleLegacy = mapped.find(entry => {
            const attachment = getDungeonMapAttachment(entry);
            if (!dungeonSiteRootsMatch(attachment.siteRoot, requestedSite)) return false;
            const document = parseDungeonMapDocument(attachment.content, attachment.siteRoot).document;
            return !document.hostSite || document.hostSite === hostContext.hostSite;
        });
        if (compatibleLegacy) return compatibleLegacy;
        return rows.find(entry => String(entry?.comment || '').trim() === canonicalSite) || null;
    }
    return rows.find(entry => {
        const label = String(entry?.comment || '').trim();
        return label && !label.includes('::') && dungeonSiteRootsMatch(label, canonicalSite);
    }) || null;
}

function nextEntryUid(entries) {
    const uids = Object.keys(entries || {}).map(Number).filter(Number.isFinite);
    return uids.length ? Math.max(...uids) + 1 : 0;
}

/**
 * Exact scoped map catalog across mutable, human-readable book names.
 */
export function loadArchitectSites(lore, scopeId, preferredName = 'Locations') {
    if (!lore || !scopeId) throw new Error('Map Architect requires an immutable lore scope.');
    const books = {};
    const sites = {};
    const roots = new Set();
    for (const name of lore.listScopeBooks(scopeId)) {
        const data = lore.getBook(name);
        books[name] = { name, revision: lore.getBookRevision(name), data };
        for (const entry of Object.values(data.entries)) {
            const attachment = getDungeonMapAttachment(entry);
            if (!attachment) continue;
            const root = normalizeDungeonLabel(entry.comment || attachment.siteRoot);
            if (roots.has(root)) throw new MultihogStateError('More than one scoped map has this canonical site name.',
                'MAP_SITE_AMBIGUOUS', 409);
            roots.add(root);
        }
        for (const [key, site] of Object.entries(buildDungeonSitesFromLocationEntries(data.entries, name))) {
            if (sites[key]) throw new MultihogStateError('More than one scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
            sites[key] = { ...site, bookName: name };
        }
    }
    const locationBooks = lore.catalog({ scopeId }).filter(row => row.category === 'LOC').map(row => row.book);
    let bookName = locationBooks[0] || preferredName;
    if (!books[bookName]) {
        const names = new Set(lore.listBooks().map(book => book.name.toLowerCase()));
        const base = bookName;
        let suffix = 2;
        while (names.has(bookName.toLowerCase())) bookName = base + ' (' + suffix++ + ')';
    }
    return { bookName, sites, books, book: books[bookName] || null };
}

/**
 * Prepare only affected scoped entries without writing. Host, child and descendant
 * edits may span books, but share one revision-checked lore transaction at commit.
 */
export function prepareArchitectMap({
    lore,
    prefix,
    siteRoot,
    mapDocument,
    locationCore = '',
    locationKeys = [],
    hostContext = null,
    scopeId = '',
    settings = {},
    inspected,
    includeManifest = [],
}) {
    const requestedSite = text(siteRoot);
    const site = text(hostContext?.peerSite || requestedSite);
    const snapshot = inspected || loadArchitectSites(lore, scopeId, campaignLocationsBookName(prefix) || 'Locations');
    const allBooks = Object.fromEntries(Object.entries(snapshot.books).map(([name, book]) => [name, clone(book.data)]));
    const matchingRoots = Object.values(snapshot.sites).filter(row => dungeonSiteRootsMatch(row.siteRoot, site)
        || (hostContext && dungeonSiteRootsMatch(row.siteRoot, requestedSite)));
    if (matchingRoots.length > 1) throw new MultihogStateError('The requested map name is ambiguous.', 'MAP_SITE_AMBIGUOUS', 409);
    const hostBook = hostContext ? Object.entries(allBooks).find(([name, book]) =>
        findEntryByReference(name, book.entries, hostContext.hostEntryId))?.[0] : null;
    const bookName = matchingRoots[0]?.bookName || hostBook || snapshot.bookName;
    if (!requestedSite || !site) throw new Error('Map Architect requires an exact site root.');
    if (hostContext && Number(hostContext.peerDepth) > MAX_HOSTED_MAP_DEPTH) {
        throw new Error(`Nested maps are limited to ${MAX_HOSTED_MAP_DEPTH} mapped levels.`);
    }

    const bookData = allBooks[bookName] || emptyLocationsBook(bookName);
    allBooks[bookName] = bookData;
    bookData.entries = asObject(bookData.entries);

    let rootEntry = findArchitectMapEntry(bookData.entries, site, requestedSite, hostContext);
    const existingAttachment = rootEntry ? getDungeonMapAttachment(rootEntry) : null;
    if (existingAttachment && !hostContext) {
        if (includeManifest.length) throw new Error('include[] cannot modify an existing settlement map.');
        return {
            bookName,
            entryId: getEntryReference(bookName, rootEntry.uid, rootEntry),
            created: false,
            existing: true,
            document: parseDungeonMapDocument(existingAttachment.content, existingAttachment.siteRoot).document,
        };
    }

    if (rootEntry && text(locationCore)) {
        rootEntry.content = applyMappedSiteLocationCore(rootEntry.content, requestedSite, locationCore);
    }

    if (!rootEntry) {
        const nextUid = nextEntryUid(bookData.entries);
        const coreBody = text(locationCore);
        const coreContent = /\[CORE\]/i.test(coreBody)
            ? coreBody
            : `[CORE]\n${coreBody || mappedSiteBoilerplateCore(requestedSite)}\n[/CORE]`;
        rootEntry = {
            uid: nextUid,
            key: locationKeysForNewRoot(requestedSite, [site, ...(Array.isArray(locationKeys) ? locationKeys : [])]),
            keysecondary: [],
            comment: site,
            content: coreContent,
            constant: false,
            selective: false,
            selectiveLogic: 0,
            addMemo: true,
            order: Number(settings.routerDefaultOrder) || 100,
            position: Number(settings.routerDefaultPosition) || 0,
            disable: false,
            probability: 100,
            useProbability: false,
            depth: Number(settings.routerDefaultDepth) || 4,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            extensions: {},
        };
        bookData.entries[nextUid] = rootEntry;
    }

    let persistedDocument = existingAttachment
        ? parseDungeonMapDocument(existingAttachment.content, existingAttachment.siteRoot).document
        : clone(mapDocument);

    if (hostContext) {
        const hostRow = hostBook ? findEntryByReference(hostBook, allBooks[hostBook].entries, hostContext.hostEntryId) : null;
        const hostEntry = hostRow?.entry;
        const hostAttachment = getDungeonMapAttachment(hostEntry);
        if (!hostEntry || !hostAttachment || String(hostEntry.comment || '').trim() !== hostContext.hostSite) {
            throw new Error(`Host map "${hostContext.hostSite}" changed before the peer could be saved.`);
        }
        const hostDocument = parseDungeonMapDocument(hostAttachment.content, hostContext.hostSite).document;
        const hostAsset = promoteHostedPeerAsset(
            hostDocument,
            requestedSite,
            hostContext.expectedAssetKind,
            hostContext.hostAreaId,
            hostContext.briefDescription,
            { hidden: !!hostContext.explicit },
        );
        const livePeerSite = buildHostedPeerSitePath(hostDocument, hostAsset);
        if (livePeerSite !== site) {
            throw new Error(`Host path for "${requestedSite}" changed before the peer could be saved.`);
        }
        const peerKind = normalizeMapSiteKind(persistedDocument.kind);
        const expectedPeerKind = hostContext.expectedAssetKind === 'SUBINTERIOR' ? 'INTERIOR' : 'DUNGEON';
        if (peerKind !== expectedPeerKind) {
            throw new Error(`${hostContext.expectedAssetKind} requires a ${expectedPeerKind} peer map, received ${peerKind}.`);
        }
        persistedDocument.site = site;
        persistedDocument = stampHostedPeerDocument(persistedDocument, hostDocument, hostAsset);
        const locationIds = new Set(lore.catalog({ scopeId }).filter(row => row.category === 'LOC').map(row => row.id));
        const scopedEntries = Object.fromEntries(Object.entries(allBooks).flatMap(([name, book]) =>
            Object.entries(book.entries)
                .filter(([uid, entry]) => entry === rootEntry || getDungeonMapAttachment(entry)
                    || locationIds.has(getEntryReference(name, uid, entry)))
                .map(([uid, entry]) => [name + '/' + uid, entry])));
        reparentHostedLocationEntries(scopedEntries, rootEntry, site, requestedSite);
        hostEntry.content = replaceDungeonMapSection(hostEntry.content, serializeDungeonMapDocument(hostDocument));
    }

    if (existingAttachment) {
        rootEntry.content = ensureHostCoreMirror(rootEntry.content, persistedDocument.hostSite, persistedDocument.hostBrief);
        rootEntry.content = replaceDungeonMapSection(rootEntry.content, serializeDungeonMapDocument(persistedDocument));
    } else {
        if (persistedDocument.hostSite && persistedDocument.hostBrief) {
            rootEntry.content = ensureHostCoreMirror(rootEntry.content, persistedDocument.hostSite, persistedDocument.hostBrief);
        }
        if (!attachDungeonMapToLocationEntry(rootEntry, {
            siteRoot: site,
            content: serializeDungeonMapDocument(persistedDocument),
        })) {
            throw new Error(`Could not attach the generated map to "${site}".`);
        }
    }

    if (includeManifest.length && (existingAttachment || hostContext || normalizeMapSiteKind(persistedDocument.kind) !== 'SETTLEMENT')) {
        throw new Error('include[] is valid only for a new standalone SETTLEMENT map.');
    }
    for (const included of includeManifest) {
        const peer = Object.entries(allBooks).flatMap(([name, book]) =>
            Object.values(book.entries).filter(entry => getEntryReference(name, entry.uid, entry) === included.entryId));
        if (peer.length !== 1 || peer[0].comment !== included.site) throw new Error(`Included peer "${included.site}" changed identity.`);
        const peerEntry = peer[0];
        const attachment = getDungeonMapAttachment(peerEntry);
        if (!attachment) throw new Error(`Included peer "${included.site}" no longer has a map.`);
        const peerDocument = parseDungeonMapDocument(attachment.content, included.site).document;
        if (peerDocument.kind !== included.kind || peerDocument.hostSite || !['DUNGEON', 'INTERIOR'].includes(peerDocument.kind)) {
            throw new Error(`Included peer "${included.site}" must remain a standalone DUNGEON or INTERIOR.`);
        }
        const assets = persistedDocument.assets.filter(asset => asset.name === included.site);
        if (assets.length !== 1 || assets[0].kind !== included.assetKind) {
            throw new Error(`Settlement must contain exactly one ${included.assetKind} named "${included.site}".`);
        }
        const hostedSite = buildHostedPeerSitePath(persistedDocument, assets[0]);
        const stamped = stampHostedPeerDocument(peerDocument, persistedDocument, assets[0]);
        stamped.site = hostedSite;
        const scopedLocations = Object.fromEntries(Object.entries(allBooks).flatMap(([name, book]) =>
            Object.values(book.entries).filter(entry => entry === peerEntry || getDungeonMapAttachment(entry)
                || getEntryReference(name, entry.uid, entry)?.startsWith('LOC:'))
                .map(entry => [name + '/' + entry.uid, entry])));
        reparentHostedLocationEntries(scopedLocations, peerEntry, hostedSite, included.site);
        peerEntry.content = ensureHostCoreMirror(peerEntry.content, stamped.hostSite, stamped.hostBrief);
        peerEntry.content = replaceDungeonMapSection(peerEntry.content, serializeDungeonMapDocument(stamped));
    }

    const operations = [];
    const expectedBookRevisions = {};
    let createdRoot = null;
    for (const [name, book] of Object.entries(allBooks)) {
        const original = snapshot.books[name];
        for (const [uid, entry] of Object.entries(book.entries)) {
            const before = original?.data.entries[uid];
            if (before && JSON.stringify(before) === JSON.stringify(entry)) continue;
            expectedBookRevisions[name] = original?.revision || 0;
            if (!before) {
                if (entry === rootEntry) createdRoot = operations.length;
                operations.push({ op: 'create', book: name, entry, category: 'LOC' });
            } else {
                const id = getEntryReference(name, uid, before);
                if (before.content !== entry.content) operations.push({ op: 'replace', id, content: entry.content });
                operations.push({ op: 'patch', id, label: entry.comment, keys: entry.key, secondaryKeys: entry.keysecondary, extensions: entry.extensions });
            }
        }
    }
    const scope = lore.getScopeState(scopeId);
    return {
        bookName,
        entryId: createdRoot === null ? getEntryReference(bookName, rootEntry.uid, rootEntry) : '$created:' + createdRoot,
        created: !existingAttachment, existing: !!existingAttachment, document: persistedDocument,
        loreWrite: { operations, expectedScopeRevision: scope.revision, expectedBookRevisions,
            scopeState: { ...scope.value, campaignBooks: [...new Set([...(scope.value.campaignBooks || []), ...Object.keys(allBooks)])] } },
    };
}


export function resolveArchitectResult(plan, result) {
    const saved = { ...plan };
    delete saved.loreWrite;
    if (saved.entryId.startsWith('$created:')) {
        const index = Number(saved.entryId.slice('$created:'.length));
        saved.entryId = result.created.find(item => item.operationIndex === index)?.id;
        if (!saved.entryId) throw new Error('The committed map identity is unavailable.');
    }
    return saved;
}

export function persistArchitectMap(options) {
    const plan = prepareArchitectMap(options);
    if (!plan.loreWrite) return plan;
    const result = options.lore.commitEntries({ ...plan.loreWrite, scopeId: options.scopeId, mutationId: crypto.randomUUID() });
    return resolveArchitectResult(plan, result);
}

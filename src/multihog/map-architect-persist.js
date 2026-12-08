/**
 * Node-safe Map Architect persist. Creates or reuses a Locations root and
 * optional host SUB* gateway through LorebookRepository. Does not import router.js.
 */

import crypto from 'node:crypto';
import {
    dungeonSiteRootsMatch,
    mappedSiteBoilerplateCore,
    normalizeDungeonLabel,
    normalizeMapSiteKind,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import {
    MAX_HOSTED_MAP_DEPTH,
    promoteHostedPeerAsset,
    stampHostedPeerDocument,
} from '../../public/scripts/extensions/multihog/map-hosting.js';
import { splitEmbeddedCore } from '../lorebooks/entity-fields.js';
import { leafLocationName } from '../lorebooks/location-tree.js';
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

function findArchitectMapEntry(bookName, entries, canonicalSite, requestedSite, hostContext, mapsByEntryId) {
    const rows = Object.values(entries || {});
    const mapped = rows.filter(entry => mapsByEntryId.has(getEntryReference(bookName, entry.uid, entry)));
    const canonical = mapped.find(entry => {
        const site = mapsByEntryId.get(getEntryReference(bookName, entry.uid, entry));
        return dungeonSiteRootsMatch(site.siteRoot, canonicalSite);
    });
    if (canonical) return canonical;
    if (hostContext) {
        const compatibleLegacy = mapped.find(entry => {
            const site = mapsByEntryId.get(getEntryReference(bookName, entry.uid, entry));
            if (!dungeonSiteRootsMatch(site.siteRoot, requestedSite)) return false;
            return !site.document.hostSite || site.document.hostSite === hostContext.hostSite;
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
    }
    const catalog = lore.catalog({ scopeId });
    const catalogById = new Map(catalog.map(row => [row.id, row]));
    const readLocs = lore.readEntries(catalog.filter(row => row.category === 'LOC').map(row => row.id));
    const contentsById = new Map(readLocs.map(row => [row.id, String(row.renderedCore || row.entry?.content || '').trim()]));
    const fieldsById = new Map(readLocs.map(row => [row.id, row.fields || []]));
    const isDescendant = (row, rootId) => {
        let cursor = row;
        const seen = new Set();
        while (cursor) {
            if (cursor.id === rootId) return true;
            if (seen.has(cursor.id)) break;
            seen.add(cursor.id);
            cursor = cursor.parentId ? catalogById.get(cursor.parentId) : null;
        }
        return false;
    };
    for (const mapped of lore.listMaps({ scopeId })) {
        const siteRoot = mapped.siteRoot || mapped.document.site || mapped.path || mapped.label;
        const labelRoot = normalizeDungeonLabel(mapped.path || mapped.label || siteRoot);
        const key = normalizeDungeonLabel(siteRoot);
        if (roots.has(labelRoot) || sites[key]) {
            throw new MultihogStateError('More than one scoped map has this canonical site name.',
                'MAP_SITE_AMBIGUOUS', 409);
        }
        roots.add(labelRoot);
        const locationEntries = catalog
            .filter(candidate => candidate.category === 'LOC' && !candidate.isSkeleton && (
                isDescendant(candidate, mapped.entryId)
                || (candidate.path || candidate.label) === siteRoot
                || String(candidate.path || candidate.label).startsWith(`${siteRoot} :: `)
            ))
            .map(candidate => ({
                id: candidate.id,
                label: candidate.path || candidate.label,
                content: contentsById.get(candidate.id) || '',
            }));
        sites[key] = {
            uid: String(mapped.uid),
            entryId: mapped.entryId,
            siteRoot,
            kind: normalizeMapSiteKind(mapped.document.kind),
            document: mapped.document,
            operationIds: mapped.operationIds || [],
            bookName: mapped.book,
            bookRevision: mapped.bookRevision,
            locationEntries,
        };
    }
    const locationBooks = catalog.filter(row => row.category === 'LOC').map(row => row.book);
    let bookName = locationBooks[0] || preferredName;
    if (!books[bookName]) {
        const names = new Set(lore.listBooks().map(book => book.name.toLowerCase()));
        const base = bookName;
        let suffix = 2;
        while (names.has(bookName.toLowerCase())) bookName = base + ' (' + suffix++ + ')';
    }
    return { bookName, sites, books, fieldsById, book: books[bookName] || null };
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
    const mapsByEntryId = new Map(Object.values(snapshot.sites).map(row => [row.entryId, row]));
    const beforeMapJson = new Map();
    for (const [name, book] of Object.entries(allBooks)) {
        for (const [uid, entry] of Object.entries(book.entries || {})) {
            const id = getEntryReference(name, uid, entry);
            const mapped = mapsByEntryId.get(id);
            if (mapped?.document) {
                entry.mapDocument = clone(mapped.document);
                beforeMapJson.set(id, JSON.stringify(mapped.document));
            }
        }
    }

    let rootEntry = findArchitectMapEntry(bookName, bookData.entries, site, requestedSite, hostContext, mapsByEntryId);
    const existingSite = rootEntry ? mapsByEntryId.get(getEntryReference(bookName, rootEntry.uid, rootEntry)) : null;
    if (existingSite && !hostContext) {
        if (includeManifest.length) throw new Error('include[] cannot modify an existing settlement map.');
        return {
            bookName,
            entryId: existingSite.entryId,
            created: false,
            existing: true,
            document: clone(existingSite.document),
        };
    }

    if (rootEntry && text(locationCore)) {
        const parsed = splitEmbeddedCore(text(locationCore));
        const overview = parsed.hasCore ? parsed.fields.map(item => item.value).join('\n') : text(locationCore);
        rootEntry.nextFieldPatch = { ...(rootEntry.nextFieldPatch || {}), Overview: overview };
        if (parsed.hasCore && parsed.content) rootEntry.content = parsed.content;
    }

    const leafSiteName = leafLocationName(requestedSite);
    if (!rootEntry) {
        const nextUid = nextEntryUid(bookData.entries);
        const coreBody = text(locationCore);
        const parsed = coreBody ? splitEmbeddedCore(coreBody) : { hasCore: false, fields: [], content: '' };
        const overview = parsed.hasCore
            ? parsed.fields.map(item => item.value).join('\n')
            : (coreBody || mappedSiteBoilerplateCore(requestedSite));
        rootEntry = {
            uid: nextUid,
            key: locationKeysForNewRoot(requestedSite, [site, ...(Array.isArray(locationKeys) ? locationKeys : [])]),
            keysecondary: [],
            comment: hostContext ? leafSiteName : site,
            content: parsed.hasCore ? parsed.content : '',
            fields: { Overview: overview },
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

    let persistedDocument = existingSite
        ? clone(rootEntry.mapDocument || existingSite.document)
        : clone(mapDocument);

    if (hostContext) {
        const hostRow = hostBook ? findEntryByReference(hostBook, allBooks[hostBook].entries, hostContext.hostEntryId) : null;
        const hostEntry = hostRow?.entry;
        const hostDocument = hostEntry?.mapDocument;
        const liveHostSite = mapsByEntryId.get(hostContext.hostEntryId);
        if (!hostEntry || !hostDocument || liveHostSite?.siteRoot !== hostContext.hostSite) {
            throw new Error(`Host map "${hostContext.hostSite}" changed before the peer could be saved.`);
        }
        const hostAsset = promoteHostedPeerAsset(
            hostDocument,
            requestedSite,
            hostContext.expectedAssetKind,
            hostContext.hostAreaId,
            hostContext.briefDescription,
            { hidden: !!hostContext.explicit },
        );
        const areaName = hostDocument.areas.find(area => area.id === hostAsset.location)?.name;
        const livePeerSite = areaName ? `${hostContext.hostSite} :: ${areaName} :: ${hostAsset.name}` : '';
        if (livePeerSite !== site) {
            throw new Error(`Host path for "${requestedSite}" changed before the peer could be saved.`);
        }
        const peerKind = normalizeMapSiteKind(persistedDocument.kind);
        const expectedPeerKind = hostContext.expectedAssetKind === 'SUBINTERIOR' ? 'INTERIOR' : 'DUNGEON';
        if (peerKind !== expectedPeerKind) {
            throw new Error(`${hostContext.expectedAssetKind} requires a ${expectedPeerKind} peer map, received ${peerKind}.`);
        }
        rootEntry.comment = leafSiteName;
        rootEntry.parentId = hostContext.hostEntryId;
        rootEntry.key = locationKeysForNewRoot(requestedSite, [site, ...(Array.isArray(rootEntry.key) ? rootEntry.key : [])]);
        persistedDocument.site = leafSiteName;
        persistedDocument = stampHostedPeerDocument(persistedDocument, { ...hostDocument, site: hostContext.hostSite }, hostAsset);
        rootEntry.mapHosting = { hostEntryId: hostContext.hostEntryId, hostAreaId: hostContext.hostAreaId };
        rootEntry.mapDocument = persistedDocument;
    }

    if (persistedDocument.hostSite && persistedDocument.hostBrief) {
        rootEntry.nextFieldPatch = {
            ...(rootEntry.nextFieldPatch || {}),
            'Host Site': persistedDocument.hostSite,
            'Host Brief': persistedDocument.hostBrief,
        };
    }
    rootEntry.mapDocument = persistedDocument;

    if (includeManifest.length && (existingSite || hostContext || normalizeMapSiteKind(persistedDocument.kind) !== 'SETTLEMENT')) {
        throw new Error('include[] is valid only for a new standalone SETTLEMENT map.');
    }
    const createdRootOpRef = '$created:0';
    for (const included of includeManifest) {
        const peer = Object.entries(allBooks).flatMap(([name, book]) =>
            Object.values(book.entries).filter(entry => getEntryReference(name, entry.uid, entry) === included.entryId));
        const livePeer = mapsByEntryId.get(included.entryId);
        if (peer.length !== 1 || livePeer?.siteRoot !== included.site) throw new Error(`Included peer "${included.site}" changed identity.`);
        const peerEntry = peer[0];
        const peerDocument = peerEntry.mapDocument;
        if (!peerDocument) throw new Error(`Included peer "${included.site}" no longer has a map.`);
        if (peerDocument.kind !== included.kind || peerDocument.hostSite || !['DUNGEON', 'INTERIOR'].includes(peerDocument.kind)) {
            throw new Error(`Included peer "${included.site}" must remain a standalone DUNGEON or INTERIOR.`);
        }
        const assets = persistedDocument.assets.filter(asset => asset.name === included.site);
        if (assets.length !== 1 || assets[0].kind !== included.assetKind) {
            throw new Error(`Settlement must contain exactly one ${included.assetKind} named "${included.site}".`);
        }
        const peerLeaf = leafLocationName(included.site);
        const areaName = persistedDocument.areas.find(area => area.id === assets[0].location)?.name;
        const hostedSite = areaName ? `${persistedDocument.site} :: ${areaName} :: ${peerLeaf}` : peerLeaf;
        const stamped = stampHostedPeerDocument(peerDocument, persistedDocument, assets[0]);
        stamped.site = peerLeaf;
        peerEntry.comment = peerLeaf;
        peerEntry.parentId = createdRootOpRef;
        peerEntry.key = locationKeysForNewRoot(peerLeaf, [hostedSite, ...(Array.isArray(peerEntry.key) ? peerEntry.key : [])]);
        peerEntry.mapHosting = { hostEntryId: createdRootOpRef, hostAreaId: assets[0].location };
        peerEntry.mapDocument = stamped;
        peerEntry.nextFieldPatch = {
            ...(peerEntry.nextFieldPatch || {}),
            'Host Site': stamped.hostSite,
            'Host Brief': stamped.hostBrief,
        };
    }

    const operations = [];
    const expectedBookRevisions = {};
    let createdRoot = null;
    const pendingEntries = [];
    for (const [name, book] of Object.entries(allBooks)) {
        const original = snapshot.books[name];
        for (const [uid, entry] of Object.entries(book.entries)) {
            const nextDocument = entry.mapDocument;
            const nextHosting = entry.mapHosting;
            const nextParentId = entry.parentId;
            const nextFields = entry.fields;
            const nextFieldPatch = entry.nextFieldPatch;
            delete entry.mapDocument;
            delete entry.mapHosting;
            delete entry.parentId;
            delete entry.fields;
            delete entry.nextFieldPatch;
            const before = original?.data.entries[uid];
            const id = before ? getEntryReference(name, uid, before) : '';
            const entryChanged = !before || nextParentId !== undefined || nextFieldPatch !== undefined || JSON.stringify(before) !== JSON.stringify(entry);
            const mapChanged = nextDocument && (nextHosting !== undefined || beforeMapJson.get(id) !== JSON.stringify(nextDocument));
            if (!entryChanged && !mapChanged) continue;
            pendingEntries.push({ name, original, before, entry, id, nextDocument, nextHosting, nextParentId, nextFields, nextFieldPatch, entryChanged, mapChanged });
        }
    }
    // Emit newly created root first so `$created:0` is allocated before hosted peers reference it.
    pendingEntries.sort((left, right) => (right.entry === rootEntry ? 1 : 0) - (left.entry === rootEntry ? 1 : 0));
    for (const item of pendingEntries) {
        const { name, original, before, entry, id, nextDocument, nextHosting, nextParentId, nextFields, nextFieldPatch, entryChanged, mapChanged } = item;
        expectedBookRevisions[name] = original?.revision || 0;
        if (!before) {
            if (entry === rootEntry) createdRoot = operations.length;
            const combinedFields = { ...(nextFields || {}), ...(nextFieldPatch || {}) };
            operations.push({
                op: 'create',
                book: name,
                entry,
                category: 'LOC',
                ...(Object.keys(combinedFields).length ? { fields: combinedFields } : {}),
                ...(nextParentId !== undefined ? { parentId: nextParentId } : {}),
                ...(nextDocument ? { map: { document: nextDocument, operationIds: [], ...(nextHosting ? { hosting: nextHosting } : {}) } } : {}),
            });
        } else {
            if (entryChanged && before.content !== entry.content) operations.push({ op: 'replace', id, content: entry.content });
            if (nextParentId !== undefined
                || before.comment !== entry.comment
                || JSON.stringify(before.key) !== JSON.stringify(entry.key)
                || JSON.stringify(before.keysecondary) !== JSON.stringify(entry.keysecondary)
                || JSON.stringify(before.extensions) !== JSON.stringify(entry.extensions)) {
                operations.push({
                    op: 'patch',
                    id,
                    label: entry.comment,
                    ...(nextParentId !== undefined ? { parentId: nextParentId } : {}),
                    keys: entry.key,
                    secondaryKeys: entry.keysecondary,
                    extensions: entry.extensions,
                });
            }
            if (nextFieldPatch) operations.push({ op: 'setFields', id, patch: nextFieldPatch });
            if (mapChanged) operations.push({ op: 'setMap', id, document: nextDocument, ...(nextHosting ? { hosting: nextHosting } : {}) });
        }
    }
    const scope = lore.getScopeState(scopeId);
    const derivedDocument = hostContext
        ? { ...persistedDocument, site }
        : persistedDocument;
    return {
        bookName,
        entryId: createdRoot === null ? getEntryReference(bookName, rootEntry.uid, rootEntry) : '$created:' + createdRoot,
        created: !existingSite, existing: !!existingSite, document: derivedDocument,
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

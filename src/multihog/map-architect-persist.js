/**
 * Node-safe Map Architect persist. Creates or reuses a Locations root and
 * optional host SUB* gateway through LorebookRepository. Does not import router.js.
 */

import {
    applyMappedSiteLocationCore,
    attachDungeonMapToLocationEntry,
    buildDungeonSitesFromLocationEntries,
    dungeonSiteRootsMatch,
    getDungeonMapAttachment,
    mappedSiteBoilerplateCore,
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
        if (String(uid) === wanted) return { uid, entry };
        if (wanted.endsWith(`::${uid}`)) return { uid, entry };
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
 * Sites currently mapped in the campaign Locations book, for attachTo resolution.
 */
export function loadArchitectSites(lore, prefix) {
    const bookName = campaignLocationsBookName(prefix);
    if (!bookName || !lore) return { bookName: '', sites: {}, book: null };
    const listed = lore.listBooks().find(book => String(book.name || '').toLowerCase() === bookName.toLowerCase());
    const data = listed ? lore.getBook(listed.name) : null;
    if (!data?.entries) return { bookName, sites: {}, book: null };
    return {
        bookName: listed.name,
        sites: buildDungeonSitesFromLocationEntries(data.entries, listed.name),
        book: { name: listed.name, revision: Number(listed.revision), data },
    };
}

/**
 * Attach a validated architect document to `{prefix}_Locations`. Existing maps
 * win. Nested attachTo writes the host SUB* gateway in the same book replace.
 */
export function persistArchitectMap({
    lore,
    prefix,
    siteRoot,
    mapDocument,
    locationCore = '',
    locationKeys = [],
    hostContext = null,
    scopeId = '',
    settings = {},
}) {
    const requestedSite = text(siteRoot);
    const site = text(hostContext?.peerSite || requestedSite);
    const bookName = campaignLocationsBookName(prefix);
    if (!bookName) throw new Error('No campaign prefix is available for the Locations lorebook.');
    if (!requestedSite || !site) throw new Error('Map Architect requires an exact site root.');
    if (hostContext && Number(hostContext.peerDepth) > MAX_HOSTED_MAP_DEPTH) {
        throw new Error(`Nested maps are limited to ${MAX_HOSTED_MAP_DEPTH} mapped levels.`);
    }

    const listed = lore.listBooks().find(book => String(book.name || '').toLowerCase() === bookName.toLowerCase());
    const loaded = listed ? lore.getBook(listed.name) : null;
    const bookData = loaded ? clone(loaded) : emptyLocationsBook(bookName);
    bookData.entries = asObject(bookData.entries);

    let rootEntry = findArchitectMapEntry(bookData.entries, site, requestedSite, hostContext);
    const existingAttachment = rootEntry ? getDungeonMapAttachment(rootEntry) : null;
    if (existingAttachment && !hostContext) {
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
            disable: true,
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
        const hostRow = findEntryByReference(bookName, bookData.entries, hostContext.hostEntryId);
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
        reparentHostedLocationEntries(bookData.entries, rootEntry, site, requestedSite);
        hostEntry.content = replaceDungeonMapSection(hostEntry.content, serializeDungeonMapDocument(hostDocument));
        hostEntry.disable = true;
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
    rootEntry.disable = true;

    lore.replaceBook(bookName, bookData, {
        expectedRevision: listed ? lore.getBookRevision(listed.name) : 0,
        scopeId: String(scopeId || ''),
    });
    const saved = lore.getBook(bookName);
    const savedUid = Object.keys(asObject(saved?.entries)).find(uid => {
        const entry = saved.entries[uid];
        return entry === rootEntry
            || Number(entry?.uid) === Number(rootEntry.uid)
            || dungeonSiteRootsMatch(String(entry?.comment || ''), site);
    });
    const savedEntry = saved?.entries?.[savedUid] || rootEntry;
    return {
        bookName,
        entryId: getEntryReference(bookName, savedUid || rootEntry.uid, savedEntry),
        created: !existingAttachment,
        existing: !!existingAttachment,
        document: persistedDocument,
    };
}

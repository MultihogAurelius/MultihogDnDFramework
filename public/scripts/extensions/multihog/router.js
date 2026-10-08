import { getSettings, getEffectiveRouterCampaignPrefix, persistWorldProgressionTimer, persistMapEvolutionState, sanitizeRouterState } from './state-manager.js';
import { sendStateRequest } from './llm-client.js';
import { getRequestHeaders } from '../../../script.js';
import { cleanMessageContent, parseInWorldTime, formatInWorldTime, sanitizeLorebookRecordContent } from './memo-processor.js';
import { runtimeState } from './src/app/runtime-state.js';
import { commitEvolutionSandboxCommand } from './src/state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import {
    commitLorebookScopeState,
    listLorebookHistory,
    redoLorebookHistory,
    undoLorebookHistory,
} from './src/state/lorebook-api.js';
import { isLorebookAgentRuntimeActive } from './src/state/section-enabled.js';
import { buildSkeletonLorebookSourceContext } from './src/features/world-progression/skeleton-lorebooks.js';
import { collectScopedMappedSites, findScopedMappedSite, listScopedMappedDocuments, resolveScopedActiveMap, selectScopedMapBook } from './src/state/scoped-map-context.js';
import { isSkeletonBookName } from './src/state/lorebook-keyring.js';
import { getEntryReference, isCompactLorebookId, resolveLorebookEntry } from './src/state/lorebook-identifiers.js';
import { findMostRecentNarratorMessage, stripCyoaChoiceBlocks } from './src/state/present-now.js';
import { applyDungeonMapTransaction, attachDungeonMapToLocationEntry, applyMappedSiteLocationCore, dungeonLabelsMatch, dungeonSiteRootsMatch, normalizeDungeonLabel, normalizeMapSiteKind, extractDungeonMapSection, findLatestDungeonLocation, locationContainsSiteRoot, getDungeonMapAttachment, mappedSiteBoilerplateCore, migrateDungeonMapAttachmentToContent, parseDungeonMapDocument, reconcileDungeonMapAreaKnowledge, replaceDungeonMapSection, serializeDungeonMapDocument, DUNGEON_MAP_OPERATION_IDS_KEY } from './dungeon-reality.js';
import { buildHostedPeerSitePath, ensureHostCoreMirror, MAX_HOSTED_MAP_DEPTH, promoteHostedPeerAsset, reparentHostedLocationEntries, stampHostedPeerDocument } from './map-hosting.js';
import { isLorebookTaskRunning, stopLorebookTask } from '../../chat-submission-service.js';
import {
    buildWorldProgressionLocationDossiers,
    normalizeWorldReportMetadata,
    selectWorldProgressionLocations,
    stampLocationAdvancement,
    WORLD_REPORT_METADATA_KEY,
} from './world-progression-lib.js';

const lorebookSnapshotTargets = new WeakMap();

/** Returns true while a router pass is actively running. */
export function isRouterRunning() { return isLorebookTaskRunning(); }

/**
 * Aborts the currently-running Lorebook Agent pass, if any.
 * Only the owning foreground task can stop its durable server run.
 */
export function stopRouterPass() {
    if (isLorebookTaskRunning()) {
        const pending = stopLorebookTask();
        void pending.catch(error => console.error('[Multihog] Could not stop Lorebook task:', error));
        return pending;
    }
    return Promise.resolve(false);
}

/**
 * Returns the current campaign prefix (user override in settings, else chat id).
 * Returns '' only if there is no usable prefix.
 */
function getLivePrefix() {
    const ctx = SillyTavern.getContext();
    return getEffectiveRouterCampaignPrefix(ctx.chatId || '');
}

function isSkeletonEntryId(entryId) {
    if (!entryId || typeof entryId !== 'string' || !entryId.includes('::')) return false;
    return isSkeletonBookName(entryId.split('::')[0]);
}

/**
 * Broadcasts an agent step to the UI for the Terminal view.
 */
function broadcastStep(type, content, metadata = {}) {
    document.dispatchEvent(new CustomEvent('rt_lore_agent_step', {
        detail: { type, content, metadata: { source: 'lorebook_agent', ...metadata }, timestamp: Date.now() }
    }));
}

/** Return the exact books associated with the active immutable campaign scope. */
async function getScopedLorebookNames() {
    const result = await fetchLorebookCatalogResult([], []);
    return result.books;
}

export async function isWorldInfoBookKnown(bookName) {
    const wanted = String(bookName || '').trim().toLowerCase();
    if (!wanted) return false;
    return (await getScopedLorebookNames()).some(name => String(name || '').toLowerCase() === wanted);
}

function cloneRouterValue(value, fallback) {
    const cloned = JSON.parse(JSON.stringify(value ?? fallback));
    const target = value && typeof value === 'object' ? lorebookSnapshotTargets.get(value) : null;
    if (target && cloned && typeof cloned === 'object') lorebookSnapshotTargets.set(cloned, { ...target });
    return cloned;
}

function getRouterChatId(ctx = SillyTavern.getContext()) {
    return runtimeState.currentChatId
        || ctx?.chatId
        || null;
}

function ensureLorebookScopeId(settings = getSettings(), ctx = SillyTavern.getContext()) {
    const chatId = getRouterChatId(ctx);
    if (!chatId) return '';
    if (!settings.lorebookScopeId) {
        settings.lorebookScopeId = chatId;
    }
    return settings.lorebookScopeId;
}

async function fetchLorebookCatalogResult(bookNames, activeIds = []) {
    const response = await fetch('/api/worldinfo/catalog', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            scopeId: ensureLorebookScopeId(),
            bookNames,
            excludeIds: activeIds,
        }),
    });
    if (!response.ok) throw new Error(`Lorebook catalog unavailable (HTTP ${response.status}).`);
    const result = await response.json();
    return {
        books: Array.isArray(result?.books) ? result.books : [],
        entries: Array.isArray(result?.entries) ? result.entries : [],
    };
}

async function fetchLorebookCatalog(bookNames, activeIds = []) {
    return (await fetchLorebookCatalogResult(bookNames, activeIds)).entries;
}

async function readCompactLorebookEntries(ids) {
    const response = await fetch('/api/worldinfo/entries/read', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ ids }),
    });
    if (!response.ok) throw new Error(`Could not read lore entries (HTTP ${response.status}).`);
    const result = await response.json();
    return Array.isArray(result?.entries) ? result.entries : [];
}

async function fetchScopedLorebookRows() {
    const catalog = await fetchLorebookCatalog([], []);
    return readCompactLorebookEntries(catalog.map(row => row.id));
}

async function loadScopedLorebookSnapshots() {
    const scopeId = ensureLorebookScopeId();
    if (!scopeId) throw new Error('No campaign lore scope is loaded.');
    const books = {};
    for (const name of await getScopedLorebookNames()) {
        const snapshot = await loadWorldInfoFresh(name);
        if (scopeId !== ensureLorebookScopeId()) throw new Error('The campaign changed while loading its lore.');
        if (!snapshot?.entries || !(lorebookSnapshotTargets.get(snapshot)?.revision > 0)) {
            throw new Error(`Scoped lorebook "${name}" could not be loaded. No mutation was made.`);
        }
        books[name] = snapshot;
    }
    if (scopeId !== ensureLorebookScopeId()) throw new Error('The campaign changed while loading its lore.');
    return books;
}

async function commitCompactLorebookOperations(
    operations,
    mutationId = globalThis.crypto?.randomUUID?.() || `mutation-${Date.now()}-${Math.random()}`,
    scopeStateOverride = null,
) {
    const settings = getSettings();
    const scopeState = scopeStateOverride || {
        activeRouterKeys: cloneRouterValue(settings.activeRouterKeys, []),
        activeWorldKeys: cloneRouterValue(settings.activeWorldKeys, []),
        keywordActivatedKeys: cloneRouterValue(settings.keywordActivatedKeys, []),
        pinnedRouterKeys: cloneRouterValue(settings.pinnedRouterKeys, []),
        campaignBooks: cloneRouterValue(settings.campaignBooks, []),
        routerLog: cloneRouterValue(settings.routerLog, []),
    };
    const response = await fetch('/api/worldinfo/entries/commit', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            scopeId: ensureLorebookScopeId(), mutationId, operations, scopeState,
            expectedScopeRevision: Number(settings.__lorebookScopeRevision || 0),
        }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.error || `Lorebook commit failed (HTTP ${response.status}).`);
    return result;
}

const LORE_SCOPE_KEYS = Object.freeze([
    'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys',
    'campaignBooks', 'routerLog',
]);
let loreScopeWriteQueue = Promise.resolve();

function snapshotLorebookScopeState(settings = getSettings()) {
    return Object.fromEntries(LORE_SCOPE_KEYS.map(key => [key, cloneRouterValue(settings[key], [])]));
}

/** Serialize scope-only changes so an older UI action cannot overwrite a newer one. */
export function persistLorebookScopeState() {
    loreScopeWriteQueue = loreScopeWriteQueue.then(async () => {
        const settings = getSettings();
        const result = await commitLorebookScopeState(
            ensureLorebookScopeId(), snapshotLorebookScopeState(settings),
            Number(settings.__lorebookScopeRevision || 0),
        );
        applyLorebookScopeState(result);
        return result;
    });
    return loreScopeWriteQueue;
}

async function flushLorebookScopeWrites() {
    await loreScopeWriteQueue;
}

function applyLorebookScopeState(result, settings = getSettings()) {
    const value = result?.scopeState?.value;
    if (!value || typeof value !== 'object') return;
    Object.defineProperty(settings, '__lorebookScopeRevision', {
        value: Number(result.scopeState.revision || 0), writable: true, configurable: true, enumerable: false,
    });
    for (const key of [
        'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys',
        'campaignBooks', 'routerLog',
    ]) {
        if (Object.hasOwn(value, key)) settings[key] = cloneRouterValue(value[key], value[key]);
    }
}

/**
 * Record a lorebook in the active scope's compatibility name list. Ownership is
 * stored by the database association; this list is never used for activation.
 * @param {string} bookName
 * @param {object} [settings]
 * @returns {boolean} true when the list changed
 */
export function rememberCampaignBook(bookName, settings = getSettings()) {
    if (!bookName) return false;
    const chatId = getRouterChatId();
    if (!chatId) return false;
    const existing = new Set(settings.campaignBooks || []);
    const before = existing.size;
    existing.add(bookName);
    settings.campaignBooks = [...existing];
    const changed = existing.size !== before;
    if (changed) void persistLorebookScopeState();
    return changed;
}

/** Loads the authoritative SQLite book snapshot. */
async function loadWorldInfoFresh(bookName) {
    const target = { name: bookName, scopeId: ensureLorebookScopeId(), chatId: getRouterChatId() };
    try {
        const response = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: bookName }),
        });
        // A completed backend response is authoritative, including "not found".
        if (!response.ok) return null;
        const data = await response.json();
        const header = response.headers.get('X-Lorebook-Revision');
        if (!data || typeof data !== 'object' || !data.entries || header === null
            || !Number.isInteger(Number(header)) || Number(header) < 0) return null;
        lorebookSnapshotTargets.set(data, { ...target, revision: Number(header) });
        return data;
    } catch (_) {
        return null;
    }
}

async function saveWorldInfoSnapshot(bookName, bookData, ctx, operationLabel) {
    const target = lorebookSnapshotTargets.get(bookData);
    if (!target || target.name !== bookName || target.scopeId !== ensureLorebookScopeId()
        || target.chatId !== getRouterChatId()) {
        throw new Error(`${operationLabel}: reload the campaign's lore before editing. No mutation was made.`);
    }
    const response = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: bookName, data: bookData, scopeId: target.scopeId,
            expectedRevision: target.revision, mutationId: crypto.randomUUID() }),
    });
    if (!response.ok) {
        throw new Error(`${operationLabel}: failed to restore ${bookName}: HTTP ${response.status}`);
    }
    const result = await response.json();
    if (target.scopeId !== ensureLorebookScopeId() || target.chatId !== getRouterChatId()) {
        throw new Error(`${operationLabel}: saved to the original campaign; the active campaign changed before acknowledgement.`);
    }
    const canonical = result?.data || bookData;
    lorebookSnapshotTargets.set(canonical, { ...target, revision: Number(result.revision) });
    return canonical;
}

/** Read committed scoped maps. Rendering and manual preflight never mutate lore. */
export async function loadScopedDungeonMaps() {
    const books = await loadScopedLorebookSnapshots();
    return { books, sites: collectScopedMappedSites(books) };
}

function rootEntryByExactSite(entries, site) {
    return Object.values(entries || {}).find(entry => {
        const label = String(entry?.comment || '').trim();
        return label && !label.includes('::') && label === site;
    }) || null;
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

/**
 * Atomically attach a validated Map Architect document to its root Location.
 * Existing maps always win: concurrent/repeated tool calls never overwrite canon.
 */
export async function persistArchitectDungeonMap(siteRoot, mapDocument, {
    requireNew = false,
    locationKeys = null,
    locationCore = '',
    includeManifest = [],
    hostContext = null,
} = {}) {
    const ctx = SillyTavern.getContext();
    const settings = getSettings();
    const requestedSite = String(siteRoot || '').trim();
    const site = String(hostContext?.peerSite || requestedSite).trim();
    if (!requestedSite || !site) throw new Error('Map Architect requires an exact site root.');
    if (hostContext && Number(hostContext.peerDepth) > MAX_HOSTED_MAP_DEPTH) {
        throw new Error(`Nested maps are limited to ${MAX_HOSTED_MAP_DEPTH} mapped levels.`);
    }

    const books = await loadScopedLorebookSnapshots();
    const bookName = selectScopedMapBook(books, site, [hostContext?.hostEntryId,
        ...includeManifest.map(item => item.entryId)]) || `Locations — ${crypto.randomUUID().slice(0, 8)}`;
    let bookData = books[bookName] || null;
    // Work on a detached snapshot so validation or a failed backend save cannot
    // leak partial host/promotion edits through an old cache-backed loader.
    if (bookData) bookData = cloneRouterValue(bookData, null);
    if (!bookData) {
        bookData = {
            entries: {},
            name: bookName,
            scan_depth: 4,
            token_budget: 400,
            recursive: false,
            extensions: { rpgCategory: 'LOC' },
        };
        lorebookSnapshotTargets.set(bookData, { name: bookName, scopeId: ensureLorebookScopeId(),
            chatId: getRouterChatId(), revision: 0 });
    }

    let rootEntry = findArchitectMapEntry(bookData.entries, site, requestedSite, hostContext);
    const existingAttachment = rootEntry ? getDungeonMapAttachment(rootEntry) : null;
    if (existingAttachment) {
        if (requireNew) {
            throw new Error(`A mapped location named "${site}" already exists.`);
        }
        if (Array.isArray(includeManifest) && includeManifest.length) {
            throw new Error('include[] cannot modify a settlement that already has a stored map.');
        }
        if (!hostContext) {
            return {
                bookName,
                entryId: getEntryReference(bookName, rootEntry.uid, rootEntry),
                created: false,
                existing: true,
                document: parseDungeonMapDocument(existingAttachment.content, existingAttachment.siteRoot).document,
            };
        }
    }

    if (requireNew && rootEntry) {
        throw new Error(`A location named "${site}" already exists. Use + MAP on that root instead.`);
    }

    if (rootEntry && String(locationCore || '').trim()) {
        rootEntry.content = applyMappedSiteLocationCore(rootEntry.content, requestedSite, locationCore);
    }

    if (!rootEntry) {
        const uids = Object.keys(bookData.entries || {}).map(Number).filter(Number.isFinite);
        const nextUid = uids.length ? Math.max(...uids) + 1 : 0;
        const coreBody = String(locationCore || '').trim();
        const coreContent = /\[CORE\]/i.test(coreBody)
            ? coreBody
            : `[CORE]\n${coreBody || mappedSiteBoilerplateCore(requestedSite)}\n[/CORE]`;
        rootEntry = {
            uid: nextUid,
            key: locationKeysForNewRoot(requestedSite, [
                site,
                ...(Array.isArray(locationKeys) ? locationKeys : String(locationKeys || '').split(/[,;\n]/)),
            ]),
            keysecondary: [],
            comment: site,
            content: coreContent,
            constant: false,
            selective: false,
            selectiveLogic: 0,
            addMemo: true,
            order: settings.routerDefaultOrder ?? 100,
            position: settings.routerDefaultPosition ?? 0,
            disable: true,
            probability: 100,
            useProbability: false,
            depth: settings.routerDefaultDepth ?? 4,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            extensions: { rpgCategory: 'LOC' },
        };
        bookData.entries[nextUid] = rootEntry;
    }

    let persistedDocument = existingAttachment
        ? parseDungeonMapDocument(existingAttachment.content, existingAttachment.siteRoot).document
        : JSON.parse(JSON.stringify(mapDocument));

    if (hostContext) {
        const hostUid = resolveLorebookEntry(hostContext.hostEntryId, { [bookName]: bookData }, { allowLabel: false })?.uid;
        const hostEntry = bookData.entries?.[hostUid];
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

    const includes = Array.isArray(includeManifest) ? includeManifest : [];
    if (includes.length && normalizeMapSiteKind(persistedDocument.kind) !== 'SETTLEMENT') {
        throw new Error('include[] is valid only for a new SETTLEMENT map.');
    }
    for (const included of includes) {
        const peerEntry = rootEntryByExactSite(bookData.entries, String(included.site || '').trim());
        const lockedUid = resolveLorebookEntry(included.entryId, { [bookName]: bookData }, { allowLabel: false })?.uid;
        if (!peerEntry || String(peerEntry.uid) !== String(lockedUid)) {
            throw new Error(`Included peer "${included.site}" changed identity before the settlement could be saved.`);
        }
        const peerAttachment = getDungeonMapAttachment(peerEntry);
        if (!peerAttachment) throw new Error(`Included peer "${included.site}" no longer exists.`);
        const peerDocument = parseDungeonMapDocument(peerAttachment.content, included.site).document;
        if (peerDocument.kind !== included.kind || !['DUNGEON', 'INTERIOR'].includes(peerDocument.kind)) {
            throw new Error(`Included peer "${included.site}" changed kind before the settlement could be saved.`);
        }
        const matchingAssets = (persistedDocument.assets || []).filter(asset => asset.name === included.site && asset.kind === included.assetKind);
        if (matchingAssets.length !== 1) {
            throw new Error(`Settlement must contain exactly one ${included.assetKind} asset named "${included.site}".`);
        }
        const hostedSite = buildHostedPeerSitePath(persistedDocument, matchingAssets[0]);
        const stamped = stampHostedPeerDocument(peerDocument, persistedDocument, matchingAssets[0]);
        stamped.site = hostedSite;
        reparentHostedLocationEntries(bookData.entries, peerEntry, hostedSite, included.site);
        peerEntry.content = ensureHostCoreMirror(peerEntry.content, stamped.hostSite, stamped.hostBrief);
        peerEntry.content = replaceDungeonMapSection(peerEntry.content, serializeDungeonMapDocument(stamped));
        peerEntry.disable = true;
    }
    rootEntry.disable = true;
    const savedBook = await saveWorldInfoSnapshot(bookName, bookData, ctx, 'Map Architect persistence');
    rootEntry = savedBook.entries[rootEntry.uid];

    const chatId = getRouterChatId(ctx);
    if (chatId) {
        rememberCampaignBook(bookName, settings);
    }
    document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));

    return {
        bookName,
        entryId: getEntryReference(bookName, rootEntry.uid, rootEntry),
        created: !existingAttachment,
        existing: !!existingAttachment,
        document: persistedDocument,
    };
}

/**
 * Replace the root Location's [MAP] from manual JSON editing in the map inspector.
 * Does not create new roots or overwrite a site that lost its map attachment.
 */
export async function persistManualDungeonMapDocument(siteRoot, mapDocument) {
    const ctx = SillyTavern.getContext();
    const settings = getSettings();
    const site = String(siteRoot || '').trim();
    if (!site) throw new Error('Site root is required.');
    if (!mapDocument || typeof mapDocument !== 'object') throw new Error('Map document is required.');

    const books = await loadScopedLorebookSnapshots();
    const context = findScopedMappedSite(books, site);
    if (!context) throw new Error(`No mapped Location root found for "${site}" in this campaign.`);
    const bookName = context.bookName;
    const bookData = books[bookName];
    const rootEntry = bookData.entries[context.uid];
    const existingAttachment = getDungeonMapAttachment(rootEntry);
    if (!existingAttachment) throw new Error(`"${site}" has no private map to edit.`);
    const existingDocument = parseDungeonMapDocument(existingAttachment.content, existingAttachment.siteRoot).document;
    const oldHost = String(existingDocument.hostSite || '').trim();
    const newHost = String(mapDocument.hostSite || '').trim();
    const oldBrief = String(existingDocument.hostBrief || '').trim();
    const newBrief = String(mapDocument.hostBrief || '').trim();
    if (oldHost !== newHost || oldBrief !== newBrief) {
        throw new Error('hostSite/hostBrief are runtime-owned and cannot be added, removed, edited, or re-hosted in the manual JSON editor.');
    }

    if (migrateDungeonMapAttachmentToContent(rootEntry)) {
        // legacy extension blob upgraded to [MAP] in content
    }
    rootEntry.content = replaceDungeonMapSection(
        rootEntry.content,
        serializeDungeonMapDocument(mapDocument),
    );
    reconcileDungeonMapAreaKnowledge(rootEntry, bookData.entries);
    rootEntry.disable = true;

    const savedBook = await saveWorldInfoSnapshot(bookName, bookData, ctx, 'Manual map JSON edit');
    const savedRootEntry = savedBook.entries[rootEntry.uid];

    const chatId = getRouterChatId(ctx);
    if (chatId) {
        rememberCampaignBook(bookName, settings);
    }
    document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));

    return {
        bookName,
        entryId: getEntryReference(bookName, rootEntry.uid, savedRootEntry),
        document: mapDocument,
    };
}

/** True when a Location root with this site name already exists. */
export async function locationRootExists(siteRoot) {
    const site = String(siteRoot || '').trim();
    if (!site) return false;
    const books = await loadScopedLorebookSnapshots();
    return Object.values(books).some(book => Object.values(book.entries).some(entry => {
        const label = String(entry?.comment || '').trim();
        return label && !label.includes('::') && dungeonSiteRootsMatch(label, site);
    }));
}

/**
 * Remove the private [MAP] from a Locations entry without deleting the lore record.
 * CORE/chronicles stay. Evolution trajectory for that site is dropped so a later
 * map is not biased by the deleted occupancy clock.
 */
export async function deleteDungeonMapFromLocationEntry(id) {
    const raw = String(id || '');
    if (!isCompactLorebookId(raw)) return { ok: false, error: 'An immutable lorebook entry id is required.' };
    const identity = getChatIdentity(), signal = getChatViewSignal();
    if (identity.state !== 'loaded') return { ok: false, error: 'Load a campaign before removing its map.' };
    try {
        const books = await loadScopedLorebookSnapshots();
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return { ok: false, detached: true };
        const row = resolveLorebookEntry(raw, books, { allowLabel: false });
        if (!row || !extractDungeonMapSection(row.entry?.content)) return { ok: false, error: 'The scoped location has no private map.' };
        const target = lorebookSnapshotTargets.get(books[row.bookName]);
        if (target?.chatId !== identity.chatId || !(target.revision > 0)) {
            return { ok: false, error: 'Reload the map before removing it.' };
        }
        const result = await commitEvolutionSandboxCommand({ type: 'detach-map' },
            { chatId: identity.chatId, siteId: raw, expectedBookRevision: target.revision });
        if (!result.ok || result.detached || signal.aborted || getChatIdentity().chatId !== identity.chatId) {
            return { ...result, ok: false };
        }
        document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));
        return result;
    } catch (error) { return { ok: false, error: error.message || 'Map removal failed.' }; }
}

/** List bounded database-owned lore changes; no browser snapshot is captured. */
export async function captureRouterLoreState() {
    return listLorebookHistory(ensureLorebookScopeId());
}

/** Load the Locations book plus the active mapped-site context, if any. */
export async function loadActiveDungeonMapContext() {
    const ctx = SillyTavern.getContext();
    const prefix = getLivePrefix();
    const currentLocation = findLatestDungeonLocation(ctx.chat || []);
    const books = await loadScopedLorebookSnapshots();
    return {
        prefix,
        books,
        context: resolveActiveDungeonContext(books, prefix, currentLocation),
        currentLocation,
    };
}

/** Load every attached [MAP] in the campaign Locations book. */
export async function loadAllMappedSiteContexts() {
    const ctx = SillyTavern.getContext();
    const prefix = getLivePrefix();
    const currentLocation = findLatestDungeonLocation(ctx.chat || []);
    const books = await loadScopedLorebookSnapshots();
    const sites = listScopedMappedDocuments(books).map(site => ({
        ...site,
        bookRevision: lorebookSnapshotTargets.get(books[site.bookName])?.revision,
        prefix,
        currentLocation,
    }));
    return { prefix, books, sites, currentLocation };
}

/**
 * Load one mapped site by root label for manual Map Updater / inspector passes.
 * @param {string} siteRoot
 */
export async function loadDungeonMapContextForSite(siteRoot) {
    const wanted = normalizeDungeonLabel(siteRoot);
    if (!wanted) return null;
    const loaded = await loadAllMappedSiteContexts();
    if (!loaded) return null;
    const site = (loaded.sites || []).find(candidate => normalizeDungeonLabel(candidate.siteRoot) === wanted);
    if (!site) return null;
    const footer = loaded.currentLocation || '';
    const isActiveSite = locationContainsSiteRoot(footer, site.siteRoot);
    return {
        prefix: loaded.prefix,
        books: loaded.books,
        currentLocation: footer,
        isActiveSite,
        context: {
            prefix: loaded.prefix,
            bookName: site.bookName,
            uid: site.uid,
            entryId: site.entryId,
            siteRoot: site.siteRoot,
            currentLocation: footer,
            document: site.document,
        },
    };
}

export function resolveActiveDungeonContext(allBooks, prefix, currentLocation) {
    const context = resolveScopedActiveMap(allBooks, currentLocation);
    return context ? { ...context, prefix } : null;
}

function createMappedChildLocationEntry(uid, rootLabel, areaName, chronicle, settings) {
    return {
        uid,
        key: cleanKeys([areaName, rootLabel]),
        keysecondary: [],
        comment: `${rootLabel} :: ${areaName}`,
        content: `[CORE]\n${areaName} is a location within ${rootLabel}; its permanent details are established through play.\n[/CORE]\n${chronicle}`,
        constant: false,
        selective: false,
        selectiveLogic: 0,
        addMemo: true,
        order: settings.routerDefaultOrder ?? 100,
        position: settings.routerDefaultPosition ?? 0,
        disable: !settings.routerNativeKeywordActivation,
        probability: 100,
        useProbability: false,
        depth: settings.routerDefaultDepth ?? 4,
        group: '',
        groupOverride: false,
        groupWeight: 100,
    };
}

function findMappedChildEntry(entries, rootLabel, areaName) {
    return Object.values(entries || {}).find(entry => {
        const label = String(entry?.comment || '').trim();
        const segments = label.split(/\s*::\s*/).filter(Boolean);
        if (segments.length > 1) {
            return locationContainsSiteRoot(label, rootLabel)
                && dungeonLabelsMatch(segments.at(-1), areaName);
        }
        const keys = Array.isArray(entry?.key) ? entry.key : [];
        return dungeonLabelsMatch(label, areaName) && keys.some(key => dungeonSiteRootsMatch(key, rootLabel));
    }) || null;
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

function resolveDungeonContextByUid(book, expectedContext) {
    const rootEntry = book?.entries?.[expectedContext?.uid];
    const mapBody = extractDungeonMapSection(rootEntry?.content);
    if (!rootEntry || !mapBody) return null;
    return {
        prefix: expectedContext.prefix,
        bookName: expectedContext.bookName,
        uid: expectedContext.uid,
        entryId: expectedContext.entryId,
        siteRoot: expectedContext.siteRoot,
        currentLocation: expectedContext.currentLocation,
        document: parseDungeonMapDocument(mapBody, expectedContext.siteRoot).document,
    };
}

/** Save current [MAP] plus observable child chronicles in one Locations-book write. */
export async function applyDungeonMapCommit(transaction, expectedContext, allBooks, currentTime, options = {}) {
    const requireActive = options.requireActive !== false;
    const frozenAreaIds = Array.isArray(options.frozenAreaIds) ? options.frozenAreaIds : [];
    if (!expectedContext) {
        return { ok: false, retryable: false, errors: [{ code: 'MAP_NOT_ACTIVE', path: 'map', received: transaction, hint: 'Map commands are unavailable because no mapped site is currently active.' }] };
    }
    const ctx = SillyTavern.getContext();
    const freshBook = await loadWorldInfoFresh(expectedContext.bookName, ctx);
    if (!freshBook?.entries) {
        return { ok: false, retryable: false, errors: [{ code: 'MAP_CONTEXT_CHANGED', path: 'map', received: expectedContext.siteRoot, hint: 'The mapped site could not be reloaded. Do not retry this map mutation.' }] };
    }

    let liveContext;
    if (requireActive) {
        const latestLocation = findLatestDungeonLocation(ctx.chat || []) || expectedContext.currentLocation;
        liveContext = resolveActiveDungeonContext({ [expectedContext.bookName]: freshBook }, expectedContext.prefix, latestLocation);
        if (!liveContext || liveContext.entryId !== expectedContext.entryId) {
            return { ok: false, retryable: false, errors: [{ code: 'MAP_CONTEXT_CHANGED', path: 'map', received: latestLocation, hint: 'The active mapped site changed during this pass. Do not retry this map mutation.' }] };
        }
    } else {
        liveContext = resolveDungeonContextByUid(freshBook, expectedContext);
        if (!liveContext) {
            return { ok: false, retryable: false, errors: [{ code: 'MAP_ENTRY_MISSING', path: 'map', received: expectedContext.siteRoot, hint: 'The mapped root was removed during this pass. Do not retry this map mutation.' }] };
        }
    }

    const rootEntry = freshBook.entries[liveContext.uid];
    const priorOperations = Array.isArray(rootEntry?.extensions?.[DUNGEON_MAP_OPERATION_IDS_KEY])
        ? rootEntry.extensions[DUNGEON_MAP_OPERATION_IDS_KEY]
        : [];
    const operationId = String(transaction?.operation_id || '').trim();
    const signature = mapTransactionSignature(transaction);
    const priorOperation = priorOperations.find(item => (typeof item === 'string' ? item : item?.id) === operationId);
    if (operationId && priorOperation) {
        if (typeof priorOperation === 'string' || priorOperation.signature === signature) {
            return { ok: true, alreadyApplied: true, operationId, createdAssets: [], createdAreas: [], chronicles: [] };
        }
        return { ok: false, retryable: true, errors: [{ code: 'OPERATION_ID_CONFLICT', path: 'map.operation_id', received: operationId, hint: 'This ID already belongs to a different successful transaction. Retry this new change with a new operation_id.' }] };
    }

    const mapBody = extractDungeonMapSection(rootEntry.content);
    const parsed = parseDungeonMapDocument(mapBody, liveContext.siteRoot);
    const applied = applyDungeonMapTransaction(parsed.document, transaction, { frozenAreaIds, currentTime });
    if (!applied.ok) return applied;

    const timestampRegex = /(?:\[Day\s+\d+|\[\d{1,2}\/\d{1,2}\/\d+)\b/i;
    const timePrefix = currentTime ? `[${currentTime}] ` : '';
    for (const chronicle of applied.chronicles) {
        let text = sanitizeLorebookRecordContent(chronicle.text).trim();
        if (text && timePrefix && !timestampRegex.test(text)) text = `${timePrefix}${text}`;
        if (!text) continue;
        const area = applied.document.areas.find(item => item.id === chronicle.areaId);
        if (area) area.knowledge = 'VISITED';
        let child = findMappedChildEntry(freshBook.entries, liveContext.siteRoot, chronicle.areaName);
        if (!child) {
            const uids = Object.keys(freshBook.entries || {}).map(Number).filter(Number.isFinite);
            const nextUid = uids.length ? Math.max(...uids) + 1 : 0;
            child = createMappedChildLocationEntry(nextUid, liveContext.siteRoot, chronicle.areaName, text, getSettings());
            freshBook.entries[nextUid] = child;
        } else {
            const existing = String(child.content || '').trimEnd();
            const delta = deduplicateContent(existing, text);
            if (delta) child.content = existing ? `${existing}\n${delta}` : delta;
        }
    }

    rootEntry.content = replaceDungeonMapSection(rootEntry.content, serializeDungeonMapDocument(applied.document));
    rootEntry.extensions = rootEntry.extensions || {};
    rootEntry.extensions[DUNGEON_MAP_OPERATION_IDS_KEY] = [...priorOperations, { id: applied.operationId, signature }].slice(-100);
    rootEntry.disable = true;
    await saveWorldInfoSnapshot(expectedContext.bookName, freshBook, ctx, 'Dungeon map transaction');
    allBooks[expectedContext.bookName] = freshBook;
    document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));
    return { ...applied, document: undefined };
}

/** Occupancy commits require the party to still be inside the mapped site. */
export async function applyActiveDungeonMapCommit(transaction, expectedContext, allBooks, currentTime) {
    return applyDungeonMapCommit(transaction, expectedContext, allBooks, currentTime, { requireActive: true });
}

/** Undo the newest applied database-owned Lorebook Agent change set. */
export async function rollbackRouterPass() {
    try {
        const result = await undoLorebookHistory(ensureLorebookScopeId());
        applyLorebookScopeState(result);
        if (!result.changed) return false;
        document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail: { source: 'rollback' } }));
        return true;
    } catch (error) {
        console.error('[RPG Tracker] Lorebook database undo failed:', error);
        return false;
    }
}

/** Redo the next database-owned Lorebook Agent change set. */
export async function reapplyRouterPass() {
    try {
        const result = await redoLorebookHistory(ensureLorebookScopeId());
        applyLorebookScopeState(result);
        if (!result.changed) return false;
        document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail: { source: 'redo' } }));
        return true;
    } catch (error) {
        console.error('[RPG Tracker] Lorebook database redo failed:', error);
        return false;
    }
}
async function addLorebookEntry(lorebookName, entryData) {
    const ctx = SillyTavern.getContext();
    let bookData = await loadWorldInfoFresh(lorebookName);

    if (!bookData) throw new Error(`Lorebook "${lorebookName}" failed to load. No entry was written.`);

    // Always reload fresh from disk to get accurate existing UIDs
    // (avoids uid:0 collision when multiple entries are written to a new book in one pass)
    const freshData = bookData;
    const existingUids = Object.keys(freshData?.entries || {}).map(Number).filter(n => !isNaN(n));
    const nextUid = existingUids.length > 0 ? Math.max(...existingUids) + 1 : 0;
    
    const writeTarget = freshData || bookData;
    writeTarget.entries[nextUid] = {
        uid: nextUid,
        key: entryData.keys || [entryData.label || entryData.id],
        keysecondary: [],
        comment: entryData.label || entryData.id || entryData.category || entryData.comment || 'LORE_GEN',
        content: entryData.content,
        constant: false,
        selective: false,
        selectiveLogic: 0,
        addMemo: true,
        order: 100,
        position: 0,
        disable: false,
        probability: 100,
        useProbability: false,
        depth: 4,
        group: '',
        groupOverride: false,
        groupWeight: 100,
        extensions: { rpgCategory: entryData.category || 'WI' },
    };

    const savedBook = await saveWorldInfoSnapshot(lorebookName, writeTarget, ctx, 'Lorebook entry creation');
    rememberCampaignBook(lorebookName);
    
    return getEntryReference(lorebookName, nextUid, savedBook.entries[nextUid]);
}

/**
 * Manual scene archiving tool.
 */
export async function saveSceneToLorebook(hint = "") {
    const settings = getSettings();
    const ctx = SillyTavern.getContext();

    try {
        (/** @type {any} */ (toastr)).info("Saving scene...", "Lorebook Agent");
        
        const { chat } = ctx;
        const filteredChat = (chat || []).filter(m => !m.is_system && m.mes && m.mes.trim());
        const recentChat = filteredChat.slice(-5).map(m => `${(/** @type {any} */ (m)).is_user ? 'Player' : ((/** @type {any} */ (m)).name || 'Narrator')}: ${cleanMessageContent(m)}`).join('\n\n');

        const systemPrompt = `You are the Scene Archiver. Based on the recent narrative, generate a Lorebook entry for this scene.
Output a JSON object:
{
  "id": "scene_unique_name",
  "desc": "Short description",
  "content": "Full summary of the event",
  "keys": ["Keyword1", "Keyword2"]
}`;

        const userPrompt = `## RECENT CHAT\n${recentChat}\n\n${hint ? `## USER HINT\n${hint}\n\n` : ""}Generate the JSON scene save.`;

        const routerSettings = {
            ...settings,
            connectionSource: settings.routerConnectionSource || "default",
            maxTokens: (settings.routerMaxTokens !== undefined && settings.routerMaxTokens !== null && settings.routerMaxTokens !== '') ? Number(settings.routerMaxTokens) : 1000,
        };

        const result = await sendStateRequest(routerSettings, systemPrompt, userPrompt, null, { callerId: 'scene-archive', scope: 'campaign' });
        const match = result.match(/\{[\s\S]*\}/);
        if (match) {
            const data = JSON.parse(match[0]);
            
            const prefix = getLivePrefix();
            const lorebookName = prefix ? `${prefix}World_Chronicle` : 'World Chronicle';
            const newId = await addLorebookEntry(lorebookName, {
                id: data.id,
                keys: data.keys,
                content: data.content,
                comment: 'LORE_SCENE'
            });
            
            const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            settings.routerLog.unshift({
                time: timestamp,
                activate: [newId], deactivate: [],
                reason: `Saved scene: ${data.desc} -> ${lorebookName} (${data.id})`
            });
            settings.activeRouterKeys.push(newId);
            await persistLorebookScopeState();
            document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));
            
            (/** @type {any} */ (toastr)).success(`Saved scene: ${data.desc}`, 'Lorebook Agent');
        }
    } catch (e) {
        console.error("[Lorebook Agent] Save scene failed:", e);
        (/** @type {any} */ (toastr)).error('Failed to save scene.', 'Lorebook Agent');
    }
}

/**
 * Fetches a manifest of all campaign-scoped lorebook entries for the UI.
 * @param {boolean} skipUpdate When true, skips backend name probes (fast path).
 */
export async function getLorebookManifest(skipUpdate = false) {
    const settings = getSettings();
    const scopeSanitized = sanitizeRouterState(settings);
    const scopeId = ensureLorebookScopeId(settings);
    if (!scopeId) return [];
    const catalog = await fetchLorebookCatalog([], []);
    const rows = await readCompactLorebookEntries(catalog.map(row => row.id));

    const activeRouterSet = new Set(settings.activeRouterKeys || []);
    const activeWorldSet = new Set(settings.activeWorldKeys || []);
    const pinnedSet = new Set(settings.pinnedRouterKeys || []);
    let pinReconciled = false;
    for (const id of pinnedSet) {
        const row = rows.find(item => item.id === id);
        if (!row) continue;
        const isWorld = row.book.toLowerCase().endsWith('_world') || row.book.toLowerCase() === 'world';
        if (isWorld) {
            if (!activeWorldSet.has(id)) {
                activeWorldSet.add(id);
                if (!settings.activeWorldKeys) settings.activeWorldKeys = [];
                if (!settings.activeWorldKeys.includes(id)) settings.activeWorldKeys.push(id);
                pinReconciled = true;
            }
        } else if (!activeRouterSet.has(id)) {
            activeRouterSet.add(id);
            if (!settings.activeRouterKeys) settings.activeRouterKeys = [];
            if (!settings.activeRouterKeys.includes(id)) settings.activeRouterKeys.push(id);
            pinReconciled = true;
        }
    }
    if (scopeSanitized || pinReconciled) await persistLorebookScopeState();
    return rows.map(row => ({
        id: row.id,
        book: row.book,
        uid: String(row.entry.uid),
        label: row.entry.comment || row.entry.key?.[0] || row.id,
        keys: row.entry.key || [],
        content: row.entry.content,
        is_active: activeRouterSet.has(row.id) || activeWorldSet.has(row.id),
        is_pinned: pinnedSet.has(row.id),
        has_dungeon_map: !!getDungeonMapAttachment(row.entry),
    }));
}

/** Delete a lorebook entry by immutable compact ID. */
export async function deleteLorebookEntry(id) {
    if (!isCompactLorebookId(id)) return false;
    const settings = getSettings();
    await flushLorebookScopeWrites();
    const scopeState = snapshotLorebookScopeState(settings);
    for (const key of ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']) {
        scopeState[key] = (scopeState[key] || []).filter(value => value !== id);
    }
    const result = await commitCompactLorebookOperations([{ op: 'delete', id }], undefined, scopeState);
    applyLorebookScopeState(result, settings);
    return true;
}

/**
 * Pin or unpin a lorebook entry so it stays permanently active for the Lorebook Agent.
 * Pinning always activates the entry immediately. Unpinning only removes the pin —
 * it does not force-deactivate the entry.
 * @param {string} id compact lorebook ID
 * @param {boolean} pinned
 * @returns {boolean}
 */
export async function setLorebookEntryPinned(id, pinned) {
    if (!isCompactLorebookId(id)) return false;
    await flushLorebookScopeWrites();
    const settings = getSettings();
    if (!Array.isArray(settings.pinnedRouterKeys)) settings.pinnedRouterKeys = [];

    const isWorld = id.startsWith('WORLD:');

    if (pinned) {
        if (!settings.pinnedRouterKeys.includes(id)) {
            settings.pinnedRouterKeys.push(id);
        }
        // Pin implies active
        if (isWorld) {
            if (!Array.isArray(settings.activeWorldKeys)) settings.activeWorldKeys = [];
            if (!settings.activeWorldKeys.includes(id)) settings.activeWorldKeys.push(id);
        } else {
            if (!Array.isArray(settings.activeRouterKeys)) settings.activeRouterKeys = [];
            if (!settings.activeRouterKeys.includes(id)) settings.activeRouterKeys.push(id);
        }
        // Agent/user ownership — remove from keyword auto-expire pool
        if (Array.isArray(settings.keywordActivatedKeys)) {
            settings.keywordActivatedKeys = settings.keywordActivatedKeys.filter(k => k !== id);
        }
    } else {
        settings.pinnedRouterKeys = settings.pinnedRouterKeys.filter(k => k !== id);
    }

    const result = await commitCompactLorebookOperations([], undefined, snapshotLorebookScopeState(settings));
    applyLorebookScopeState(result, settings);
    return true;
}

/**
 * Updates editable fields on a single lorebook entry in-place.
 * Reads the book first so other fields (disable, extensions, etc.) are preserved.
 * @param {string} id - immutable compact ID
 * @param {{ content?: string, key?: string[], comment?: string }} fields
 * @returns {Promise<boolean>}
 */
export async function updateLorebookEntry(id, fields) {
    if (!isCompactLorebookId(id)) return false;
    try {
        const operations = [];
        if (fields.content !== undefined) operations.push({ op: 'replace', id, content: fields.content });
        if (fields.comment !== undefined || fields.key !== undefined) {
            operations.push({
                op: 'patch',
                id,
                ...(fields.comment !== undefined ? { label: fields.comment } : {}),
                ...(fields.key !== undefined ? { keys: cleanKeys(fields.key) } : {}),
            });
        }
        if (operations.length) await commitCompactLorebookOperations(operations);
        return true;
    } catch (e) {
        console.error('[RPG Tracker] updateLorebookEntry failed:', e);
        return false;
    }
}

/**
 * Scans the assistant's narrative output for entry keywords across all scoped
 * lorebooks. Entries whose keys appear in the text are immediately added to
 * activeRouterKeys so the Lorebook Agent sees their full content this turn.
 *
 * Legacy manual UI keyword scan; required turn scans are server-owned.
 *
 * @param {string} narrativeText - The assistant message that just generated.
 * @param {{ sweepEnabled?: boolean }} [opts]
 * @returns {Promise<string[]>} compact IDs of entries newly activated this pass.
 */
export async function scanAssistantOutputForKeywords(narrativeText, opts = {}) {
    if (!narrativeText) return [];
    const sweepEnabled = opts.sweepEnabled !== false; // default true
    const settings = getSettings();
    if (!isLorebookAgentRuntimeActive(settings)) return [];

    const ctx = SillyTavern.getContext();
    const scopedRows = await fetchScopedLorebookRows();

    // ── Forward pass: activate entries whose keywords appear in the new narrative ──
    // ── or in the recent history window (Retroactive Lookback).            ──
    const lowerText = narrativeText.toLowerCase();
    const chat = ctx.chat || [];
    const recentMessages = chat.filter(m => !m.is_system); // exclude system messages

    const currentActive = new Set((settings.activeRouterKeys || []).filter(id => !isSkeletonEntryId(id)));
    const currentKeyword = new Set(settings.keywordActivatedKeys || []);
    const pinnedSet = new Set((settings.pinnedRouterKeys || []).filter(id => !isSkeletonEntryId(id)));
    // Ensure pinned entries stay in the active pool for the duration of this scan
    for (const id of pinnedSet) currentActive.add(id);
    const newlyTriggered = [];

    const directMatches = [];
    const historyMatches = [];

    // Cache loaded books so the reverse sweep can reuse them without re-loading.
    /** @type {Map<string, any>} */
    const bookCache = new Map();

    for (const row of scopedRows) {
        const bookName = row.book;
        const entry = row.entry;
        if (isSkeletonBookName(bookName)) continue;
        if (!bookCache.has(bookName)) bookCache.set(bookName, { entries: {}, scan_depth: 4 });
        const book = bookCache.get(bookName);
        const uid = entry.uid;
        book.entries[uid] = entry;
            // Mapped roots are activated exclusively by the authoritative
            // current-location hierarchy, never by incidental keyword mentions.
            if (getDungeonMapAttachment(entry)) continue;
            const fullId = getEntryReference(bookName, uid, entry);
            const keywords = Array.isArray(entry.key) ? entry.key : [];
            if (keywords.length === 0) continue;

            // Check the current narrative text (discovery)
            const isDirectMatch = keywords.some(kw =>
                typeof kw === 'string' && kw.length > 0 &&
                lowerText.includes(kw.toLowerCase())
            );

            if (isDirectMatch) {
                directMatches.push(fullId);
            } else {
                // Only check lookback history if not matched in direct text and not already active
                if (currentActive.has(fullId)) continue;
                const depth = (typeof entry.depth === 'number' && entry.depth > 0) ? entry.depth : (book.scan_depth ?? 4);
                const window = recentMessages.slice(-depth);
                const windowText = window.map(m => (m.mes || m.content || '')).join(' ').toLowerCase();
                const isHistoryMatch = keywords.some(kw =>
                    typeof kw === 'string' && kw.length > 0 &&
                    windowText.includes(kw.toLowerCase())
                );
                if (isHistoryMatch) {
                    historyMatches.push(fullId);
                }
            }
    }

    // First process history matches (lower priority)
    for (const fullId of historyMatches) {
        if (!currentActive.has(fullId)) {
            currentActive.add(fullId);
            currentKeyword.add(fullId);
            newlyTriggered.push(fullId);
        }
    }

    // Then process direct matches (highest priority)
    for (const fullId of directMatches) {
        // Move to the end of the Set to prioritize and protect from eviction/expiration
        if (currentKeyword.has(fullId)) {
            currentKeyword.delete(fullId);
        }
        currentKeyword.add(fullId);

        if (!currentActive.has(fullId)) {
            currentActive.add(fullId);
            newlyTriggered.push(fullId);
        }
    }

    // ── Keyword overflow cap ───────────────────────────────────────────────────────
    // If routerMaxKeywordOverflow > 0, evict the oldest keyword-activated entries so
    // that the total number of active entries (agent-owned + keyword) never exceeds
    // routerMaxActivations + routerMaxKeywordOverflow.
    // Agent-owned entries (not in keywordActivatedKeys) are never touched.
    {
        const kwOverflowCap = settings.routerMaxKeywordOverflow || 0;
        if (kwOverflowCap > 0) {
            const maxActive   = settings.routerMaxActivations || 12;
            const hardCeiling = maxActive + kwOverflowCap;
            const totalActive = currentActive.size;
            if (totalActive > hardCeiling) {
                const toEvict = totalActive - hardCeiling;
                // currentKeyword preserves Set insertion order (oldest first)
                let evicted = 0;
                for (const id of currentKeyword) {
                    if (evicted >= toEvict) break;
                    if (pinnedSet.has(id)) continue; // never evict user-pinned entries
                    currentActive.delete(id);
                    currentKeyword.delete(id);
                    evicted++;
                }
                if (settings.debugMode && evicted > 0) {
                    console.log(`[RPG Tracker] Keyword overflow cap: evicted ${evicted} entr${evicted !== 1 ? 'ies' : 'y'} (ceiling: ${hardCeiling}, was: ${totalActive})`);
                }
            }
        }
    }

    // ── Reverse sweep: auto-expire keyword-activated entries whose keywords ──────
    // ── are no longer present in the last `entry.depth` messages.          ──────
    // Only runs on the full onGenerationEnded pass (sweepEnabled=true), not on the
    // lightweight user-message pre-scan from the interceptor.
    if (sweepEnabled) {
        const chat = ctx.chat || [];
        const recentMessages = chat.filter(m => !m.is_system);
        const autoExpired = [];

        for (const id of currentKeyword) {
            if (newlyTriggered.includes(id)) continue;
            if (pinnedSet.has(id)) continue; // user-pinned entries never auto-expire

            const resolved = resolveLorebookEntry(id, Object.fromEntries(bookCache), { allowLabel: false });
            if (!resolved) { autoExpired.push(id); continue; }
            const book = bookCache.get(resolved.bookName);
            const entry = resolved.entry;
            if (!entry) { autoExpired.push(id); continue; }

            const keywords = Array.isArray(entry.key) ? entry.key : [];
            if (keywords.length === 0) continue;

            const depth = (typeof entry.depth === 'number' && entry.depth > 0) ? entry.depth : (book.scan_depth ?? 4);
            const window = recentMessages.slice(-depth);
            const windowText = window.map(m => (m.mes || m.content || '')).join(' ').toLowerCase();

            const stillPresent = keywords.some(kw =>
                typeof kw === 'string' && kw.length > 0 && windowText.includes(kw.toLowerCase())
            );

            if (!stillPresent) autoExpired.push(id);
        }

        if (autoExpired.length > 0) {
            for (const id of autoExpired) {
                currentActive.delete(id);
                currentKeyword.delete(id);
            }
            if (settings.debugMode) {
                console.log('[RPG Tracker] Keyword scanner auto-expired:', autoExpired);
            }
        }
    }

    // ── Persist ───────────────────────────────────────────────────────────────
    // Re-assert pins in case any earlier path dropped them
    for (const id of pinnedSet) currentActive.add(id);
    settings.activeRouterKeys = [...currentActive];
    settings.keywordActivatedKeys = [...currentKeyword].filter(id => !pinnedSet.has(id));
    settings.lastKeywordTriggeredKeys = newlyTriggered;
    await persistLorebookScopeState();

    if (settings.debugMode && newlyTriggered.length > 0) {
        console.log('[RPG Tracker] Keyword scanner activated:', newlyTriggered);
    }

    return newlyTriggered;
}

/** @param {string} bookName */
function isNpcBookName(bookName) {
    const lower = (bookName || '').toLowerCase();
    return lower.endsWith('_npcs') || lower.endsWith('_npc') || lower === 'npcs' || lower === 'npc';
}

/**
 * NPC entry IDs newly recorded (not updated) on the latest Lorebook Agent pass.
 * Used to tighten Present-Now matching so agent-created entries need a full-name hit.
 * @param {object} [settings]
 * @returns {Set<string>}
 */
function getRecentlyRecordedNpcIds(settings) {
    const log = (settings || getSettings()).routerLog?.[0];
    if (!log?.record?.length) return new Set();
    const ids = new Set();
    for (const item of log.record) {
        const raw = String(item || '').trim();
        if (!raw || /\(updated\)/i.test(raw)) continue;
        const id = raw.replace(/\s*\(.*\)\s*$/g, '').trim();
        if (id.startsWith('NPC:')) ids.add(id);
    }
    return ids;
}

/**
 * Most recent single assistant/narrator message only (not the whole multi-message
 * turn block, and never a user input — Present Now must not empty between replies).
 * @param {boolean} [includeHidden]
 * @returns {string}
 */
function getMostRecentNarrativeText(includeHidden = false) {
    const { chat } = SillyTavern.getContext();
    const msg = findMostRecentNarratorMessage(chat, { includeHidden });
    if (!msg) return '';
    const raw = String(msg.mes || msg.content || '');
    const withoutChoices = stripCyoaChoiceBlocks(raw);
    const mes = cleanMessageContent({ ...msg, mes: withoutChoices, content: withoutChoices });
    if (!mes) return '';
    if (mes.startsWith('[Summary') || mes.startsWith('(Summary') || mes.includes('Summary of past events:')) return '';
    return mes;
}

/**
 * Present-Now name scanner — separate from the Lorebook Agent keyword scanner.
 * Scans ONLY the latest single narrator message for NPC names (entry comment/label).
 * CYOA choice/button blocks are stripped first so hypothetical
 * names in action options do not count as scene presence.
 * User messages are never scanned: a player turn without explicit NPC names must
 * not clear Present Now. First/last name tokens are enough for established NPCs;
 * NPCs the agent just recorded this pass require a full-name match so loose
 * tokens/keys do not instantly populate Present Now. Lorebook key[] arrays are
 * never scanned.
 *
 * Call immediately before location scene image generation (and when building Present Now UI).
 *
 * @param {string} [narrativeText] Defaults to the latest assistant output.
 * @returns {Promise<Array<{ id: string, label: string, content: string }>>}
 */
export async function scanRecentOutputForPresentNpcs(narrativeText) {
    const settings = getSettings();
    const rawText = (narrativeText != null && narrativeText !== '')
        ? String(narrativeText)
        : getMostRecentNarrativeText(!!settings.routerIncludeHidden);
    const text = stripCyoaChoiceBlocks(rawText);
    if (!text.trim()) return [];

    const scopedRows = (await fetchScopedLorebookRows())
        .filter(row => row.category === 'NPC' || isNpcBookName(row.book));
    if (!scopedRows.length) return [];

    const recentlyRecordedNpcIds = getRecentlyRecordedNpcIds(settings);

    /** @type {Array<{ id: string, label: string, content: string }>} */
    const matched = [];
    const seenLabels = new Set();

    for (const row of scopedRows) {
            const bookName = row.book;
            const entry = row.entry;
            const uid = entry.uid;
            const fullId = getEntryReference(bookName, uid, entry);
            // Name-only: use the entry label (comment), never lorebook key[] keywords.
            const label = (entry.comment || '').replace(/^\[.*?\]\s*/i, '').trim();
            if (!label) continue;

            const requireFullName = recentlyRecordedNpcIds.has(fullId);
            if (!narrativeMentionsNpcName(text, label, { requireFullName })) continue;

            const labelKey = label.replace(/\s*\(.*?\)/g, '').trim().toLowerCase();
            if (seenLabels.has(labelKey)) continue;
            seenLabels.add(labelKey);

            matched.push({
                id: fullId,
                label,
                content: (entry.content || '').trim(),
            });
    }

    if (settings.debugMode) {
        console.log('[RPG Tracker] Present-Now name scan (latest output only):', matched.map(m => m.label));
    }
    return matched;
}

/**
 * True if narrative text mentions the NPC's full name, or any first/last name token.
 * Case-sensitive word-boundary match; ignores parenthetical suffixes and very short tokens.
 * @param {string} narrativeText
 * @param {string} npcLabel
 * @param {{ requireFullName?: boolean }} [opts] When true, only a full-name match counts (no first/last token).
 * @returns {boolean}
 */
function narrativeMentionsNpcName(narrativeText, npcLabel, opts = {}) {
    const text = String(narrativeText || '');
    const cleaned = String(npcLabel || '')
        .replace(/\s*\(.*?\)/g, '')
        .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned || text.length === 0) return false;

    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordBoundaryRe = (phrase) => new RegExp(
        `(?:^|[^\\p{L}\\p{N}])${phrase}(?:[^\\p{L}\\p{N}]|$)`,
        'u',
    );

    if (cleaned.length >= 2) {
        const fullPattern = escapeRe(cleaned).replace(/\s+/g, '\\s+');
        if (wordBoundaryRe(fullPattern).test(text)) return true;
    }

    if (opts.requireFullName) return false;

    const tokens = cleaned.split(/\s+/).filter(t => t.length >= 2);
    for (const token of tokens) {
        if (wordBoundaryRe(escapeRe(token)).test(text)) return true;
    }
    return false;
}

/**
 * Sets disable: true on every entry in all scoped lorebooks so ST's native
 * keyword scanner never injects managed entries on user-message send.
 * Idempotent — safe to call on every init / chat-change.
 */
/**
 * Removes duplicates and empty strings from an array of keywords.
 */
function cleanKeys(keys) {
    if (!Array.isArray(keys)) return [];
    const unique = [...new Set(keys.map(k => k?.trim()).filter(Boolean))];
    return unique.slice(0, 6); // Hard cap: max 6 keywords per entry to prevent keyword bloat
}

/** Site name first, then user keywords, still capped at 6. */
function locationKeysForNewRoot(site, keys) {
    const extra = Array.isArray(keys) ? keys : String(keys || '').split(/[,;\n]/);
    return cleanKeys([site, ...extra]);
}

/**
 * Given existing lorebook content and a delta the model wants to append,
 * strip any sentences/lines from the delta that are already present in the
 * existing content (the model often echoes the full entry back).
 * Returns only the truly-new content, or an empty string if nothing is new.
 */
function deduplicateContent(existing, delta) {
    if (!existing || !delta) return delta || '';
    const normExisting = existing.toLowerCase();
    // Split delta on newlines; keep a line only if it's not already in existing
    const newLines = delta.split('\n').filter(line => {
        const norm = line.replace(/^\[.*?\]\s*/g, '').trim().toLowerCase();
        // Short or empty fragments are kept as-is (timestamps, separators, etc.)
        if (norm.length < 15) return true;
        return !normExisting.includes(norm);
    });
    return newLines.join('\n').trim();
}

// -- World Progression ---------------------------------------------------------------

/**
 * Removes all entries from a lorebook while preserving book-level metadata.
 * @param {string} bookName
 * @returns {Promise<{ existed: boolean, cleared: number }>}
 */
async function clearWorldInfoBookEntries(bookName) {
    const book = await loadWorldInfoFresh(bookName);

    const cleared = book?.entries ? Object.keys(book.entries).length : 0;
    if (!book && cleared === 0) {
        return { existed: false, cleared: 0 };
    }

    const emptyBook = {
        entries: {},
        name: bookName,
        scan_depth: book?.scan_depth ?? 4,
        token_budget: book?.token_budget ?? 400,
        recursive: book?.recursive ?? false,
        extensions: book?.extensions ?? {},
    };

    const response = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: bookName, data: emptyBook, scopeId: ensureLorebookScopeId() }),
    });
    if (!response.ok) throw new Error(`Could not clear ${bookName}: HTTP ${response.status}.`);

    return { existed: true, cleared };
}

/**
 * Wipes World Progression lore + timer state for the active chat's campaign prefix.
 * Clears all reports ({prefix}_World) and skeleton seed data ({prefix}_Skeleton), resets
 * the per-chat timer, and drops active world report keys so prior chats cannot leak in.
 * @param {{ includeSkeleton?: boolean }} [opts]
 * @returns {Promise<{ prefix: string, worldBookName: string, skeletonBookName: string, worldCleared: number, skeletonCleared: number }>}
 */
export async function purgeWorldHistoryForChat(opts = {}) {
    const includeSkeleton = opts.includeSkeleton !== false;
    const settings = getSettings();
    const prefix = getLivePrefix();
    const worldBookName = prefix ? `${prefix}_World` : 'World';
    const skeletonBookName = prefix ? `${prefix}_Skeleton` : 'World_Skeleton';

    const worldResult = await clearWorldInfoBookEntries(worldBookName);
    let skeletonResult = { cleared: 0, existed: false };
    if (includeSkeleton) {
        skeletonResult = await clearWorldInfoBookEntries(skeletonBookName);
    }

    settings.activeWorldKeys = [];
    settings.worldProgressionLastFiredAtMinutes = -1;
    settings.worldProgressionLastFiredPeriodLabel = '';
    settings.worldProgressionSkeletonAtmosphereSummary = '';
    settings.worldProgressionLocationLastAdvanced = {};
    settings.mapEvolutionWorldReportApplications = {};

    persistWorldProgressionTimer();
    persistMapEvolutionState();
    await persistLorebookScopeState();

    document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));

    return {
        prefix: prefix || '(none)',
        worldBookName,
        skeletonBookName,
        worldCleared: worldResult.cleared,
        skeletonCleared: skeletonResult.cleared,
    };
}

/**
 * Parses an in-world time string (e.g. "11:52 AM, Day 3") into total minutes
 * from campaign start (Day 1, 00:00 = 0). Returns -1 if unparseable.
 * @param {string} timeStr
 * @returns {number}
 */
export function parseInWorldMinutes(timeStr) {
    if (!timeStr) return -1;
    const ddmmyyMatch = timeStr.match(/\b(\d{1,2})\/(\d{1,2})\/(\d+)\b/);
    const dayMatch = timeStr.match(/(?:Day|D)\s*(\d+)/i);
    const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (!ddmmyyMatch && !dayMatch && !timeMatch) return -1;
    return parseInWorldTime(timeStr);
}

function computePeriodLabel(startMinutes, endMinutes, intervalHours) {
    return formatInWorldTime(endMinutes);
}

/**
 * Standalone deterministic World Progression pass.
 * Fired from the World Progression manual controls. Never invoked by the Lorebook Agent itself.
 *
 * @param {string} timeStr        - Raw time string from [TIME] block (e.g. "11:52 AM, Day 3")
 * @param {number} currentMinutes - Current in-world total minutes (from parseInWorldMinutes)
 */
export async function runWorldProgressionPass(timeStr, currentMinutes, extraInstructions = null) {
    const settings = getSettings();
    const prefix = getLivePrefix();
    const worldBookName = prefix ? `${prefix}_World` : 'World';
    const intervalHours = settings.worldProgressionIntervalHours || 24;
    const keepActive = settings.worldProgressionKeepActive || 1;
    const wordTarget = 600;

    // Connection settings shared by all LLM calls within this pass
    // (consolidation pre-step + main report generation).
    const routerSettings = {
        connectionSource: settings.worldConnectionSource || 'default',
        connectionProfileId: settings.worldConnectionProfileId,
        completionPresetId: settings.worldCompletionPresetId,

    };

    const lastFiredLabel = settings.worldProgressionLastFiredPeriodLabel || '';
    const lastFired = lastFiredLabel ? parseInWorldMinutes(lastFiredLabel) : null;
    const intervalMinutes = intervalHours * 60;

    // Determine the start of the period we're reporting on
    const periodStart = lastFired !== null ? lastFired : currentMinutes - intervalMinutes;
    const periodEnd = periodStart + intervalMinutes;
    const periodLabel = computePeriodLabel(periodStart, periodEnd, intervalHours);

    broadcastStep('thought', `\uD83C\uDF0D World Progression: Checking for "${periodLabel}" report...`);

    // 1. Load ALL campaign lorebooks once.
    //    Used for: duplicate check, full lore context, and applyAction verification.
    //    No double-fetch - archiveBooks is reused throughout the function.
    const ctx = SillyTavern.getContext();
    const archiveBooks = await loadScopedLorebookSnapshots();

    // 2. Duplicate check - see if a report for this period already exists in the World book.
    const worldBook = archiveBooks[worldBookName] ?? null;
    const cleanPeriod = periodLabel.toLowerCase().trim();
    if (worldBook?.entries) {
        for (const [uid, entry] of Object.entries(worldBook.entries)) {
            const existingLabel = (entry.comment || '').toLowerCase().trim();
            if (existingLabel === cleanPeriod) {
                broadcastStep('thought', `\uD83C\uDF0D World Progression: "${periodLabel}" already exists - advancing timer.`);
                settings.worldProgressionLastFiredPeriodLabel = periodLabel;
                const metadata = normalizeWorldReportMetadata(entry, worldBookName, uid);
                settings.worldProgressionLocationLastAdvanced = stampLocationAdvancement(
                    settings.worldProgressionLocationLastAdvanced,
                    metadata.selectedLocations,
                    periodLabel,
                );
                persistWorldProgressionTimer();
                return {
                    ok: true,
                    skipped: 'duplicate',
                    periodLabel,
                    reportContent: String(entry.content || '').trim(),
                    reportId: metadata.reportId,
                    selectedLocations: metadata.selectedLocations,
                };
            }
        }
    }

    // 2b. Consolidation pre-step — fire BEFORE building lore context so the historical dump
    //     fed to the new report reflects the freshly compressed archive.
    //     This is a standalone LLM call with its OWN dedicated system prompt.
    //     It is NEVER part of the Lorebook Agent prompt and has zero per-turn token cost.
    if (settings.worldProgressionConsolidateEnabled) {
        const consolidateInterval = Math.max(2, settings.worldProgressionConsolidateInterval || 7);
        const currentWorldBook = archiveBooks[worldBookName] ?? null;
        if (currentWorldBook?.entries) {
            // Sort entries chronologically by UID (insertion order ≈ chronological)
            const allWorldEntries = Object.entries(currentWorldBook.entries)
                .sort(([a], [b]) => Number(a) - Number(b));

            // Classify entries: raw = individual period reports; consolidated = range summaries
            const isRawReport = (label) => {
                if (!/^day\s+\d+/i.test(label)) return false; // must start with "Day N"
                if (/days?\s+\d+\s*[\-\u2013\u2014]\s*\d+/i.test(label)) return false; // "Days N-M"
                if (/condensed|compressed|merged|summary/i.test(label)) return false;
                return true;
            };

            const rawEntries = allWorldEntries.filter(([, e]) =>
                isRawReport((e.comment || '').trim())
            );

            if (rawEntries.length >= consolidateInterval) {
                // Take the oldest N raw reports for consolidation
                const toConsolidate = rawEntries.slice(0, consolidateInterval);

                // Build a content dump for the LLM
                const rawDump = toConsolidate
                    .map(([, e]) => `### ${(e.comment || '').trim()}\n${(e.content || '').trim()}`)
                    .join('\n\n');

                // Determine the day range covered by these reports
                const dayNums = toConsolidate.map(([, e]) => {
                    const m = (e.comment || '').match(/Day\s+(\d+)/i);
                    return m ? parseInt(m[1], 10) : null;
                }).filter(n => n !== null);
                const minDay = dayNums.length ? Math.min(...dayNums) : 1;
                const maxDay = dayNums.length ? Math.max(...dayNums) : minDay;
                const consolidatedLabel = (minDay === maxDay)
                    ? `Day ${minDay} (Condensed)`
                    : `Days ${minDay}\u2013${maxDay}`;

                // Dedicated consolidation system prompt — never reused anywhere else
                const consolidationSystemPrompt =
`You are the World Archivist. Compress the following World Progression reports into a single, unified summary while preserving maximum narrative signal.

## RULES
1. Merge all reports into a single coherent, present-tense narrative.
2. Always retain temporal context. The summary MUST begin with the overall period label (e.g. "[${consolidatedLabel}]"). Never remove all temporal markers.
3. Preserve every unique location-scale or wider-current fact — institutional developments, location changes, economic shifts, environmental conditions, public sentiment, and causal reversals. Named entities may remain only where needed to identify historical causes; do not turn them into new simulation subjects. Never replace detailed facts with generic summaries.
4. Eliminate only true redundancies — if the same fact repeats across multiple reports, write it once.
5. Target 40–60% of the combined original token count.
6. Format: dense prose or tight bullet points, no filler, no markdown headers beyond the period label. 1–2 sentences per development.
7. Output ONLY the compressed report content. No preamble, no tags, no meta-commentary.`;

                const consolidationUserPrompt =
`Compress the following ${toConsolidate.length} World Progression reports into a single summary for the period **${consolidatedLabel}**.

${rawDump}`;

                broadcastStep('thought', `\uD83C\uDF0D World Progression: Consolidating ${toConsolidate.length} reports into \"${consolidatedLabel}\"...`);

                let consolidatedContent = null;
                try {
                    consolidatedContent = await sendStateRequest(routerSettings, consolidationSystemPrompt, consolidationUserPrompt, null, { stream: true, debugSource: 'World Progression', callerId: 'world-progression-consolidate-inline', scope: 'campaign' });
                } catch (e) {
                    broadcastStep('error', `World Progression consolidation failed: ${e.message} — continuing without consolidation.`);
                }

                if (consolidatedContent && consolidatedContent.trim()) {
                    // Reload the world book from disk for a fresh write
                    let freshBook = null;
                    freshBook = await loadWorldInfoFresh(worldBookName);
                    if (!freshBook?.entries) freshBook = currentWorldBook;

                    // Add the consolidated entry
                    const allUids = Object.keys(freshBook.entries).map(Number).filter(n => !isNaN(n));
                    const nextUid = allUids.length > 0 ? Math.max(...allUids) + 1 : 0;
                    freshBook.entries[nextUid] = {
                        uid: nextUid,
                        key: [],
                        keysecondary: [],
                        comment: consolidatedLabel,
                        content: consolidatedContent.trim(),
                        constant: false,
                        selective: false, selectiveLogic: 0, addMemo: true,
                        order: settings.routerDefaultOrder ?? 100,
                        position: settings.routerDefaultPosition ?? 0,
                        disable: true,
                        probability: 100, useProbability: false,
                        depth: settings.routerDefaultDepth ?? 4,
                        role: null,
                        group: '', groupOverride: false, groupWeight: 100,
                    };

                    // Delete the raw entries that were consolidated
                    const toDeleteUids = toConsolidate.map(([uid]) => uid);
                    for (const uid of toDeleteUids) {
                        const fullId = getEntryReference(worldBookName, uid, freshBook.entries[uid]);
                        delete freshBook.entries[uid];
                        settings.activeWorldKeys = (settings.activeWorldKeys || []).filter(k => k !== fullId);
                    }
                    await persistLorebookScopeState();

                    freshBook = await saveWorldInfoSnapshot(
                        worldBookName, freshBook, ctx, 'World Progression consolidation');

                    // Update the in-memory archive so the lore context build step reads fresh data
                    archiveBooks[worldBookName] = freshBook;

                    broadcastStep('thought', `\uD83C\uDF0D World Progression: \"${consolidatedLabel}\" consolidated — ${toDeleteUids.length} raw reports removed.`);
                }
            }
        }
    }

    // 3. Historical macro context only. Location lore and pertinent read-only
    //    constraints are assembled below by buildWorldProgressionLocationDossiers().
    const historicalReportLines = [];
    for (const [bookName, book] of Object.entries(archiveBooks)) {
        const nameLower = String(bookName || '').toLowerCase();
        const isWorldBook = nameLower.endsWith('_world') || nameLower === 'world';
        if (!isWorldBook || !book?.entries) continue;
        let sortedEntries = Object.entries(book.entries)
            .sort(([left], [right]) => Number(left) - Number(right));
        const historyLookback = settings.worldProgressionHistoryLookback ?? 0;
        if (historyLookback > 0) sortedEntries = sortedEntries.slice(-historyLookback);
        for (const [, entry] of sortedEntries) {
            const content = String(entry?.content || '').trim();
            if (!content) continue;
            const label = String(entry?.comment || entry?.key?.[0] || 'Prior report').trim();
            historicalReportLines.push(`### ${label}\n${content}`);
        }
    }
    const historicalDump = historicalReportLines.length
        ? historicalReportLines.join('\n\n')
        : 'No prior World Progression reports.';

    // 4. Grab recent narrative blocks (for current scene context) if configured
    let recentNarrative = '';
    const wpLookback = settings.worldProgressionLookback ?? 0;
    if (wpLookback > 0) {
        const { chat } = ctx;
        const narrativeBlocks = [];
        if (Array.isArray(chat)) {
            let found = 0;
            for (const msg of [...chat].reverse()) {
                if (found >= wpLookback) break;
                if (msg.is_system || msg.is_user) continue;
                let mes = (msg.mes || '').trim()
                    .replace(/<details[^>]*>[\s\S]*?<\/details>/gi, '')
                    .replace(/<think[^>]*>[\s\S]*?<\/think>/gi, '').trim();
                if (mes) { narrativeBlocks.unshift(mes); found++; }
            }
        }
        recentNarrative = narrativeBlocks.join('\n\n');
    }

    const locationContext = buildWorldProgressionLocationDossiers(archiveBooks, {
        prefix,
        exclusionList: settings.worldProgressionExclusionList || '',
    });
    const selectedDossiers = selectWorldProgressionLocations(locationContext.dossiers, {
        count: settings.worldProgressionLocationsPerReport ?? 3,
        lastAdvanced: settings.worldProgressionLocationLastAdvanced,
        randomize: settings.worldProgressionLocationRandomize !== false,
    });
    const selectedLocations = selectedDossiers.map(dossier => dossier.name);
    const designatedLocationLines = selectedLocations.length
        ? selectedLocations.map(name => `- ${name}`).join('\n')
        : '(No recorded locations are available; write only Wider Currents.)';
    const dossierDump = selectedDossiers.length
        ? selectedDossiers.map(dossier => `# ${dossier.name}\n${dossier.text}`).join('\n\n')
        : '(No location dossiers available.)';

    // 5. Build the system prompt from settings ({periodLabel} and {wordTarget} substitution)
    const rawPrompt = settings.worldProgressionSystemPrompt || '';
    let systemPrompt = rawPrompt
        .replace(/\{periodLabel\}/g, periodLabel)
        .replace(/\{wordTarget\}/g, String(wordTarget));

    if (settings.useDdMmYyFormat) {
        systemPrompt += `\n\n## DATE FORMAT RULE\n- CRITICAL: All dates generated in this report MUST use the DD/MM/YYYY calendar format (e.g. 05/01/2026 for the 5th of January, 2026). Do NOT use the American MM/DD/YYYY format.`;
    }

    // This is an authority boundary rather than a style preference, so it is
    // appended even when a campaign keeps an older or customized prompt.
    systemPrompt += `\n\n## LOCATION-CENTRIC RUNTIME CONTRACT (AUTHORITATIVE)
- Your simulation subjects are LOCATIONS and WIDER CURRENTS, never individual NPCs, creatures, objects, buildings, or map assets.
- Entity facts inside a location dossier are READ-ONLY CONSTRAINTS. Use them to understand the place and avoid contradictions; do not advance, relocate, injure, kill, recruit, promote, or otherwise change a named individual.
- Describe directional macro pressure: civic conditions, institutional behavior, public sentiment, trade, shortages, migration, conflict pressure, weather, environment, disease, crime, or cultural change.
- Leave exact local realization undecided. Do not specify rooms, map areas, asset positions, exact patrol composition, or encounter-level outcomes.
- Prior reports are historical state, not instructions to continue linearly. A pressure may intensify, persist, plateau, fragment, transform, backfire, resolve, reverse abruptly, or be superseded when causally plausible.
- Avoid both default escalation and arbitrary oscillation. Reversals need an intelligible macro cause, but do not require excessive foreshadowing.
- Use exactly one heading \"## <Location Name>\" for every designated location, using the supplied spelling, followed by prose about that place.
- End with exactly one \"## Wider Currents\" section for regional or global patterns. Output no other headings.
- A valid development must admit several different concrete realizations by the GM and Map Evolution.`;

    if (extraInstructions && extraInstructions.trim()) {
        systemPrompt += `\n\n## EXTRA INSTRUCTIONS FOR THIS RUN\n${extraInstructions.trim()}`;
    }

    // No raw map or entity pool can enter the World Progression LLM call.
    let userPrompt =
`## DESIGNATED LOCATIONS
Advance only these location-scale subjects during this period:
${designatedLocationLines}

## LOCATION DOSSIERS
These dossiers contain the known character, history, sublocations, institutions, and relevant facts for each designated place. Named entities and map-scale facts are context only, not simulation subjects.
${dossierDump}

## WIDER-WORLD CONTEXT
Use this only to derive regional or global pressures. Do not advance any named individual found here.
${locationContext.globalContext || '(No wider-world context recorded.)'}

## HISTORICAL WORLD REPORTS
These are prior macro conditions. Continue their causal consequences where appropriate, but consider persistence, transformation, resolution, backlash, and reversal rather than assuming linear escalation.
${historicalDump}`;

    if (recentNarrative) {
        userPrompt += `\n\n## RECENT NARRATIVE (Current Scene Context)\n${recentNarrative}`;
    }

    userPrompt += `\n\nWrite the World Progression report for **${periodLabel}**, with exactly one section for every designated location and a final Wider Currents section.`;

    // 6. Send the LLM request using the Lorebook Agent connection settings
    broadcastStep('thought', `\uD83C\uDF0D World Progression: Generating report for "${periodLabel}" (${selectedLocations.length} locations, ${historicalReportLines.length} prior reports)...`);
    let reportContent;
    try {
        reportContent = await sendStateRequest(routerSettings, systemPrompt, userPrompt, null, { stream: true, debugSource: 'World Progression', callerId: 'world-progression-report', scope: 'campaign' });
    } catch (e) {
        broadcastStep('error', `World Progression generation failed: ${e.message}`);
        return { ok: false, error: e.message };
    }
    if (!reportContent || !reportContent.trim()) {
        broadcastStep('error', 'World Progression: LLM returned empty response.');
        return { ok: false, error: 'empty' };
    }

    // 7. Store the entry via applyAction (routes to the _World lorebook).
    //    archiveBooks already loaded in step 1 - no re-fetch needed.
    const entryKeys = ['world progression', 'world report', periodLabel.toLowerCase()];
    const dayNum = periodLabel.match(/day\s+(\d+)/i)?.[1];
    if (dayNum) entryKeys.push(`day ${dayNum}`);

    await applyAction({
        record: [{ label: periodLabel, keys: entryKeys, content: reportContent.trim(), category: 'WORLD' }],
        reason: `World Progression: auto-generated report for ${periodLabel}`,
    }, archiveBooks, timeStr, '');

    // 8. Rolling window: keep only the N most recent WORLD entries active.
    let freshWorldBook = null;
    let reportId = '';
    freshWorldBook = await loadWorldInfoFresh(worldBookName);
    if (!freshWorldBook?.entries) throw new Error('The committed World Report could not be loaded. No follow-up mutation was made.');

    if (freshWorldBook?.entries) {
        const sorted = Object.entries(freshWorldBook.entries)
            .sort(([a], [b]) => Number(a) - Number(b));
        const reportPair = [...sorted].reverse().find(([, entry]) =>
            String(entry?.comment || '').trim().toLowerCase() === cleanPeriod
        );
        if (reportPair) {
            const [uid, entry] = reportPair;
            reportId = getEntryReference(worldBookName, uid, entry);
            entry.extensions = {
                ...(entry.extensions || {}),
                [WORLD_REPORT_METADATA_KEY]: {
                    reportId,
                    periodLabel,
                    selectedLocations: [...selectedLocations],
                },
            };
            try {
                freshWorldBook = await saveWorldInfoSnapshot(
                    worldBookName, freshWorldBook, ctx, 'World Report routing metadata');
            } catch (error) {
                console.warn('[RPG Tracker] Could not persist World Report routing metadata through the API.', error);
            }
        }
        const allWorldIds = sorted.map(([uid, entry]) => getEntryReference(worldBookName, uid, entry));
        const toActivate = allWorldIds.slice(-keepActive);
        const toDeactivate = allWorldIds.slice(0, Math.max(0, allWorldIds.length - keepActive));

        if (toActivate.length > 0 || toDeactivate.length > 0) {
            // Reload archive after the new entry was written for accurate verification
            const freshArchive = {};
            for (const n of Object.keys(archiveBooks)) {
                const b = await loadWorldInfoFresh(n);
                if (b?.entries) freshArchive[n] = b;
            }
            freshArchive[worldBookName] = freshWorldBook;
            await applyAction({
                activate: toActivate,
                deactivate: toDeactivate,
                reason: `World Progression: rolling window (keep ${keepActive} active)`,
            }, freshArchive, timeStr, '');
        }
    }

    // 9. Advance the timer — only the period label is stored; numeric field is legacy.
    settings.worldProgressionLastFiredPeriodLabel = periodLabel;
    settings.worldProgressionLocationLastAdvanced = stampLocationAdvancement(
        settings.worldProgressionLocationLastAdvanced,
        selectedLocations,
        periodLabel,
    );
    persistWorldProgressionTimer();

    broadcastStep('finish', `\uD83C\uDF0D World Progression: "${periodLabel}" report saved.`);
    if (typeof runtimeState.renderRouterUI === 'function') runtimeState.renderRouterUI();
    return {
        ok: true,
        reportContent: reportContent.trim(),
        periodLabel,
        reportId,
        selectedLocations,
    };
}
// -- World Skeleton ------------------------------------------------------------------

/**
 * Parses the raw LLM output from the skeleton generation pass into macro
 * premise records, grouped by section header (## FACTIONS, ## LOCATIONS, etc.).
 * Returns an array of { label, content, category } objects.
 * @param {string} rawText
 * @returns {Array<{label: string, content: string, category: string}>}
 */
function parseSkeletonOutput(rawText) {
    const categoryMap = {
        'FACTIONS': 'FAC',
        'FACTION': 'FAC',
        'LOCATIONS': 'LOC',
        'LOCATION': 'LOC',
        'CONFLICTS': 'EVENT',
        'CONFLICT': 'EVENT',
        'EVENTS': 'EVENT',
    };

    const records = [];
    const lines = rawText.split('\n');
    
    let currentCategory = null;
    let currentItem = null;

    const sectionRegex = /^##\s+([A-Z]+)/i;
    const subHeaderRegex = /^###\s+(.+)/;
    const listRegexBold = /^\s*(?:[\*\-\d\.\s]*)\s*\*\*(.+?)\*\*\s*[:\-]?\s*(.*)/;
    const listRegexPlain = /^\s*(?:[\*\-\d\.\s]*)\s*([^:\-\n]+)\s*[:\-]\s*(.*)/;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmedLine = line.trim();

        // 1. Check for ## Section Header
        const secMatch = line.match(sectionRegex);
        if (secMatch) {
            if (currentItem) {
                records.push(currentItem);
                currentItem = null;
            }
            const key = secMatch[1].toUpperCase();
            currentCategory = categoryMap[key] || null;
            continue;
        }

        // Unknown sections — notably the retired NPC/NPCS category emitted by
        // an old custom prompt — are intentionally ignored.
        if (!currentCategory) continue;

        // 2. Check for ### Sub-header
        const subMatch = line.match(subHeaderRegex);
        if (subMatch) {
            if (currentItem) {
                records.push(currentItem);
            }
            currentItem = {
                label: subMatch[1].trim(),
                content: '',
                category: currentCategory
            };
            continue;
        }

        // 3. Bold names are explicit entry titles. A plain `Name: description`
        // line is only a title when no entry is open; otherwise it is ordinary
        // content such as `Parties involved:` or a hyphenated description.
        let listMatch = line.match(listRegexBold);
        if (!listMatch && !currentItem) {
            listMatch = line.match(listRegexPlain);
        }
        if (listMatch) {
            if (currentItem) {
                records.push(currentItem);
            }
            currentItem = {
                label: listMatch[1].trim(),
                content: listMatch[2].trim(),
                category: currentCategory
            };
            continue;
        }

        // 4. Append to existing item content
        if (currentItem) {
            if (trimmedLine) {
                if (currentItem.content) {
                    currentItem.content += ' ' + trimmedLine;
                } else {
                    currentItem.content = trimmedLine;
                }
            }
        }
    }

    if (currentItem) {
        records.push(currentItem);
    }

    // Clean up content strings (collapse multiple spaces, remove quotes)
    for (const rec of records) {
        rec.content = rec.content.replace(/\s+/g, ' ').trim();
        if (rec.content.startsWith('"') && rec.content.endsWith('"')) {
            rec.content = rec.content.slice(1, -1).trim();
        }
        if (rec.content.startsWith("'") && rec.content.endsWith("'")) {
            rec.content = rec.content.slice(1, -1).trim();
        }
    }

    return records.filter(r => r.label && r.content && ['FAC', 'LOC', 'EVENT'].includes(r.category));
}

/**
 * Generates the World Skeleton: a hidden lorebook of foundational undiscovered
 * macro premises (factions, locations, conflicts) seeded from the user's Skeleton Source.
 * Saves all entries to [CampaignPrefix]_Skeleton. Overwrites any existing skeleton.
 *
 * @param {string} atmosphereSummary - User-provided Skeleton Source material (legacy setting name retained)
 * @returns {Promise<number>} Number of skeleton entries created
 */
export async function runSkeletonGenerationPass(atmosphereSummary, append = false, useExisting = true) {
    const settings = getSettings();
    const prefix = getLivePrefix();
    const skeletonBookName = prefix ? `${prefix}_Skeleton` : 'World_Skeleton';

    broadcastStep('thought', `\uD83D\uDDE6 World Skeleton: Generating entries...`);

    let skeletonBook = null;
    if (append) {
        skeletonBook = await loadWorldInfoFresh(skeletonBookName);
    }
    if (!skeletonBook || !skeletonBook.entries) {
        skeletonBook = { entries: {}, name: skeletonBookName, scan_depth: 4, token_budget: 400, recursive: false, extensions: {} };
    }

    const factionCount = settings.worldProgressionSkeletonFactions ?? 4;
    const locationCount = settings.worldProgressionSkeletonLocations ?? 4;
    const conflictCount = settings.worldProgressionSkeletonConflicts ?? 3;
    const atmosphere = (atmosphereSummary || settings.worldProgressionSkeletonAtmosphereSummary || '').trim();

    let systemPrompt = (settings.worldProgressionSkeletonSystemPrompt || '')
        .replace(/\{factionCount\}/g, String(factionCount))
        .replace(/\{locationCount\}/g, String(locationCount))
        .replace(/\{conflictCount\}/g, String(conflictCount));

    systemPrompt += `\n\n## MACRO-ONLY SKELETON CONTRACT (AUTHORITATIVE)
- The World Skeleton contains only FACTIONS, LOCATIONS, and CONFLICTS/EVENTS.
- Never create an NPC/NPCS section or a named-individual skeleton entry.
- Named individuals in source material are canon constraints only. Do not extract, duplicate, or transform them into skeleton entries.
- World Progression advances locations and wider currents; ordinary NPC lore is created by the GM and Lorebook Agent when an individual becomes real in play.`;

    let sourceLorebooksStr = '';
    if (settings.worldProgressionSkeletonUseLorebooks) {
        let sourceBookNames = Array.isArray(settings.worldProgressionSkeletonLorebookFilter)
            ? settings.worldProgressionSkeletonLorebookFilter
            : [];
        if (sourceBookNames.length === 0) {
            sourceBookNames = await getScopedLorebookNames();
        }
        const scopedBookNames = new Set(await getScopedLorebookNames());
        sourceBookNames = sourceBookNames.filter(name => scopedBookNames.has(name));
        sourceLorebooksStr = await buildSkeletonLorebookSourceContext(
            sourceBookNames,
            bookName => loadWorldInfoFresh(bookName),
            { lorebookOnly: !!settings.worldProgressionSkeletonLorebookOnly },
        );
        if (settings.worldProgressionSkeletonLorebookOnly) {
            if (!sourceLorebooksStr) {
                throw new Error('Lorebook-only mode is enabled, but the selected source lorebooks contain no usable entries.');
            }
            systemPrompt += `\n\n## LOREBOOK-ONLY MODE — OVERRIDES EXACT COUNTS
Only output factions, locations, and conflicts explicitly mentioned in the supplied lorebook source material. Do not invent, infer, or extrapolate premises. Ignore the requested category counts; output the eligible macro premises established by the source material, and omit an empty category section. Never output named individuals.`;
        }
    }

    // Gather existing entity details to avoid duplication and provide full context
    let existingEntitiesStr = '';
    if (append && useExisting && skeletonBook.entries) {
        const entries = Object.values(skeletonBook.entries)
            .filter(e => e.comment && e.content && ['FAC', 'LOC', 'EVENT'].includes(e.extensions?.rpgCategory));
        if (entries.length > 0) {
            const formattedEntries = entries.map(e => {
                const cleanContent = e.content.replace(/^\[Day 0 Baseline\]\n?/i, '').trim();
                return `### ${e.comment}\n${cleanContent}`;
            }).join('\n\n');
            existingEntitiesStr = `Avoid duplicating these or generating similar premises. Build on top of or expand this context with new, unique macro premises:\n\n${formattedEntries}`;
        }
    }

    let userPrompt = `## SKELETON SOURCE\n${atmosphere || '(No written Skeleton Source provided — use the other supplied source material.)'}\n\n`;
    if (sourceLorebooksStr) {
        userPrompt += `${sourceLorebooksStr}\n\n`;
    }
    if (existingEntitiesStr) {
        userPrompt += `## EXISTING SKELETON PREMISES\n${existingEntitiesStr}\n\n`;
    }
    userPrompt += `Generate ${append ? 'additional' : 'the'} world skeleton ${append ? 'premises' : ''} now.`;

    const routerSettings = {
        connectionSource: settings.worldConnectionSource || 'default',
        connectionProfileId: settings.worldConnectionProfileId,
        completionPresetId: settings.worldCompletionPresetId,

    };

    let rawOutput;
    try {
        rawOutput = await sendStateRequest(routerSettings, systemPrompt, userPrompt, null, { callerId: 'world-skeleton', scope: 'campaign' });
    } catch (e) {
        broadcastStep('error', `World Skeleton generation failed: ${e.message}`);
        throw e;
    }
    if (!rawOutput?.trim()) {
        broadcastStep('error', 'World Skeleton: LLM returned empty response.');
        throw new Error('Empty skeleton response');
    }

    const records = parseSkeletonOutput(rawOutput);
    if (records.length === 0) {
        broadcastStep('error', 'World Skeleton: Could not parse any entries from LLM output.');
        throw new Error('No parseable skeleton entries');
    }

    // Determine starting uid for new entries
    let uid = 0;
    if (append && skeletonBook.entries) {
        const keys = Object.keys(skeletonBook.entries).map(Number);
        if (keys.length > 0) {
            uid = Math.max(...keys) + 1;
        }
    }

    for (const rec of records) {
        const prefixMap = { 'FAC': 'FACTION', 'LOC': 'LOCATION', 'EVENT': 'CONFLICT' };
        const typePrefix = prefixMap[rec.category] || 'ENTITY';
        const typePrefixedLabel = `${typePrefix}: ${rec.label}`;

        skeletonBook.entries[uid] = {
            uid,
            key: [], // No keywords to prevent narrative activation
            keysecondary: [],
            comment: typePrefixedLabel,
            content: `[Day 0 Baseline]\n${rec.content}`,
            constant: false, selective: false, selectiveLogic: 0, addMemo: true,
            order: 100, position: 0,
            disable: true, // Always disabled — never injected into narrative context
            probability: 100, useProbability: false,
            depth: 4, group: '', groupOverride: false, groupWeight: 100,
            extensions: { rpgCategory: rec.category, rpgSkeleton: true },
        };
        uid++;
    }

    const saveRes = await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: skeletonBookName, data: skeletonBook, scopeId: ensureLorebookScopeId() })
    });
    if (!saveRes.ok) {
        broadcastStep('error', `World Skeleton: Failed to save lorebook (HTTP ${saveRes.status})`);
        throw new Error(`Save failed: ${saveRes.status}`);
    }

    // Register in campaignBooks if not already there
    const chatId = runtimeState.currentChatId;
    if (chatId) {
        rememberCampaignBook(skeletonBookName, settings);
    }

    broadcastStep('finish', `\uD83D\uDDE6 World Skeleton: ${records.length} entries generated and saved to "${skeletonBookName}".`);
    return records.length;
}

/**
 * Manually consolidates a specific number of raw World Progression reports.
 * @param {number} targetCount - Number of raw reports to consolidate.
 * @returns {Promise<string>} - The consolidated label (e.g., "Days 1-7").
 */
export async function runWorldProgressionConsolidationPass(targetCount) {
    const settings = getSettings();
    const prefix = getLivePrefix();
    const worldBookName = prefix ? `${prefix}_World` : 'World';

    const routerSettings = {
        connectionSource: settings.worldConnectionSource || 'default',
        connectionProfileId: settings.worldConnectionProfileId,
        completionPresetId: settings.worldCompletionPresetId,

    };

    const ctx = SillyTavern.getContext();
    const archiveBooks = await loadScopedLorebookSnapshots();

    const currentWorldBook = archiveBooks[worldBookName] ?? null;
    if (!currentWorldBook?.entries) {
        throw new Error(`World lorebook "${worldBookName}" not found or empty.`);
    }

    // Sort entries chronologically by UID
    const allWorldEntries = Object.entries(currentWorldBook.entries)
        .sort(([a], [b]) => Number(a) - Number(b));

    const isRawReport = (label) => {
        if (!/^day\s+\d+/i.test(label)) return false;
        if (/days?\s+\d+\s*[\-\u2013\u2014]\s*\d+/i.test(label)) return false;
        if (/condensed|compressed|merged|summary/i.test(label)) return false;
        return true;
    };

    const rawEntries = allWorldEntries.filter(([, e]) =>
        isRawReport((e.comment || '').trim())
    );

    if (rawEntries.length < 2) {
        throw new Error(`Need at least 2 raw reports to consolidate. Found ${rawEntries.length}.`);
    }

    const countToUse = Math.max(2, Math.min(targetCount || 7, rawEntries.length));
    const toConsolidate = rawEntries.slice(0, countToUse);

    const rawDump = toConsolidate
        .map(([, e]) => `### ${(e.comment || '').trim()}\n${(e.content || '').trim()}`)
        .join('\n\n');

    const dayNums = toConsolidate.map(([, e]) => {
        const m = (e.comment || '').match(/Day\s+(\d+)/i);
        return m ? parseInt(m[1], 10) : null;
    }).filter(n => n !== null);
    const minDay = dayNums.length ? Math.min(...dayNums) : 1;
    const maxDay = dayNums.length ? Math.max(...dayNums) : minDay;
    const consolidatedLabel = (minDay === maxDay)
        ? `Day ${minDay} (Condensed)`
        : `Days ${minDay}\u2013${maxDay}`;

    const consolidationSystemPrompt =
`You are the World Archivist. Compress the following World Progression reports into a single, unified summary while preserving maximum narrative signal.

## RULES
1. Merge all reports into a single coherent, present-tense narrative.
2. Always retain temporal context. The summary MUST begin with the overall period label (e.g. "[${consolidatedLabel}]"). Never remove all temporal markers.
3. Preserve every unique fact — faction developments, NPC actions, location changes, economic shifts, and plot developments. Never replace detailed facts with generic summaries (e.g. writing "Various events occurred" is a critical failure).
4. Eliminate only true redundancies — if the same fact repeats across multiple reports, write it once.
5. Target 40–60% of the combined original token count.
6. Format: dense prose or tight bullet points, no filler, no markdown headers beyond the period label. 1–2 sentences per development.
7. Output ONLY the compressed report content. No preamble, no tags, no meta-commentary.`;

    const consolidationUserPrompt =
`Compress the following ${toConsolidate.length} World Progression reports into a single summary for the period **${consolidatedLabel}**.

${rawDump}`;

    broadcastStep('thought', `\uD83C\uDF0D World Progression: Manually consolidating ${toConsolidate.length} reports into "${consolidatedLabel}"...`);

    const consolidatedContent = await sendStateRequest(routerSettings, consolidationSystemPrompt, consolidationUserPrompt, null, { stream: true, debugSource: 'World Progression', callerId: 'world-progression-consolidate-manual', scope: 'campaign' });
    if (!consolidatedContent || !consolidatedContent.trim()) {
        throw new Error("LLM returned an empty response during consolidation.");
    }

    // Reload for fresh write
    let freshBook = null;
    freshBook = await loadWorldInfoFresh(worldBookName);
    if (!freshBook?.entries) freshBook = currentWorldBook;

    const allUids = Object.keys(freshBook.entries).map(Number).filter(n => !isNaN(n));
    const nextUid = allUids.length > 0 ? Math.max(...allUids) + 1 : 0;
    freshBook.entries[nextUid] = {
        uid: nextUid,
        key: [],
        keysecondary: [],
        comment: consolidatedLabel,
        content: consolidatedContent.trim(),
        constant: false,
        selective: false, selectiveLogic: 0, addMemo: true,
        order: settings.routerDefaultOrder ?? 100,
        position: settings.routerDefaultPosition ?? 0,
        disable: true,
        probability: 100, useProbability: false,
        depth: settings.routerDefaultDepth ?? 4,
        role: null,
        group: '', groupOverride: false, groupWeight: 100,
    };

    const toDeleteUids = toConsolidate.map(([uid]) => uid);
    for (const uid of toDeleteUids) {
        const fullId = getEntryReference(worldBookName, uid, freshBook.entries[uid]);
        delete freshBook.entries[uid];
        settings.activeWorldKeys = (settings.activeWorldKeys || []).filter(k => k !== fullId);
    }
    await persistLorebookScopeState();

    await saveWorldInfoSnapshot(worldBookName, freshBook, ctx, 'World Progression consolidation');

    broadcastStep('finish', `\uD83C\uDF0D World Progression: "${consolidatedLabel}" consolidated — ${toDeleteUids.length} raw reports removed.`);
    return consolidatedLabel;
}

/**
 * Generates a generalized single-paragraph Skeleton Source based on a chat lookback.
 * Uses sendStateRequest to execute the generation call.
 * @param {number} lookbackCount
 * @returns {Promise<string>}
 */
export async function runAtmosphereGenerationPass(lookbackCount) {
    const settings = getSettings();
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    if (chat.length === 0) {
        throw new Error('No chat history available to generate Skeleton Source material.');
    }

    // Grab the last lookbackCount messages
    const recentMessages = chat.slice(-lookbackCount);

    // Format them
    const lines = [];
    for (const msg of recentMessages) {
        const sender = msg.name || (msg.is_user ? 'User' : 'Assistant');
        let text = msg.mes || msg.content || '';
        if (Array.isArray(text)) {
            text = text.filter(p => p && p.type === 'text').map(p => p.text || '').join('\n');
        } else if (typeof text !== 'string') {
            text = String(text);
        }
        // Basic cleanup of tracking structures
        text = text.replace(/###\s*STATE MEMO[^]*?(?=\n\[RNG_QUEUE|\n###|\n\[(?!RNG_QUEUE)[A-Z]|$)/i, '');
        text = text.replace(/\[RNG_QUEUE(?:_d100)?\s[^\]]*\][\s\S]*?\[\/RNG_QUEUE(?:_d100)?\][ \t]*\n?/gi, '');
        text = text.replace(/\[[A-Z_]+\][\s\S]*?\[\/[A-Z_]+\]/g, '');
        text = text.replace(/###\s*CURRENT USER INPUT[^\n]*\n?/gi, '');
        text = text.replace(/\[Continue the narrative\]/gi, '');
        text = text.trim();

        if (text) {
            lines.push(`${sender}: ${text}`);
        }
    }

    if (lines.length === 0) {
        throw new Error('No readable chat messages found within the lookback window.');
    }

    const formattedChatHistory = lines.join('\n\n');

    const systemPrompt =
`You are a World Architect. Analyze the provided chat history segment and extract a concise, generalized Skeleton Source for world generation.

## Skeleton Source Definition
A single paragraph describing the world's broad social texture, environment, hierarchy, technology or magic level, recurring tensions, and thematic tone.
- Generalize from the setting rather than copying story entities verbatim.
- Do NOT name or identify player characters, party members, NPCs, factions, institutions, locations, quests, or conflicts from the chat.
- Do NOT list or summarize specific plot events.
- Never turn a party member or current story participant into Skeleton Source material.
- Do not invent facts unsupported by the chat.

Output ONLY the single-paragraph Skeleton Source. No preamble or meta-commentary.`;

    const userPrompt =
`## RECENT CHAT HISTORY
${formattedChatHistory}

Generate the Skeleton Source:`;

    const routerSettings = {
        connectionSource: settings.worldConnectionSource || 'default',
        connectionProfileId: settings.worldConnectionProfileId,
        completionPresetId: settings.worldCompletionPresetId,

    };

    // Fall back to general settings if world specific settings are empty
    if (routerSettings.connectionSource === 'default') {
        routerSettings.connectionProfileId = settings.connectionProfileId;
        routerSettings.completionPresetId = settings.completionPresetId;

    }

    const rawOutput = await sendStateRequest(routerSettings, systemPrompt, userPrompt, null, { callerId: 'world-skeleton-source', scope: 'campaign' });
    if (!rawOutput?.trim()) throw new Error('LLM returned an empty response.');

    // Clean up surrounding quotes/newlines
    let summary = rawOutput.trim();
    if (summary.startsWith('"') && summary.endsWith('"')) {
        summary = summary.slice(1, -1).trim();
    }
    if (summary.startsWith("'") && summary.endsWith("'")) {
        summary = summary.slice(1, -1).trim();
    }

    return summary;
}

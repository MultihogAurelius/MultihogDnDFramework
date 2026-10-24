import { getSettings, getEffectiveRouterCampaignPrefix } from './state-manager.js';
import { getRequestHeaders } from '../../../script.js';
import { cleanMessageContent } from './memo-processor.js';
import { runtimeState } from './src/app/runtime-state.js';
import { commitEvolutionSandboxCommand } from './src/state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import { readCampaignLoreManifest } from '../../multihog/lore-catalog.js';
import {
    commitLorebookScopeState,
} from './src/state/lorebook-api.js';
import { collectScopedMappedSites, findScopedMappedSite, listScopedMappedDocuments, resolveScopedActiveMap } from './src/state/scoped-map-context.js';
import { isSkeletonEntry } from './src/state/lore-entry-role.js';
import { getEntryReference, isCompactLorebookId, resolveLorebookEntry } from './src/state/lorebook-identifiers.js';
import { findMostRecentNarratorMessage, stripCyoaChoiceBlocks, narrativeMentionsNpcName } from './src/state/present-now.js';
import { normalizeDungeonLabel, normalizeMapSiteKind, extractDungeonMapSection, findLatestDungeonLocation, locationContainsSiteRoot, getDungeonMapAttachment, migrateDungeonMapAttachmentToContent, parseDungeonMapDocument, reconcileDungeonMapAreaKnowledge, replaceDungeonMapSection, serializeDungeonMapDocument } from './dungeon-reality.js';
import { isLorebookTaskRunning, stopLorebookTask } from '../../chat-submission-service.js';
export { archiveCurrentScene as saveSceneToLorebook } from '../../multihog/scene-archive-client.js';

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
    return settings.lorebookScopeId || chatId;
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


/** Read the current immutable campaign scope without reconciliation writes. */
export async function getLorebookManifest() {
    return readCampaignLoreManifest();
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
 * Removes duplicates and empty strings from an array of keywords.
 */
function cleanKeys(keys) {
    if (!Array.isArray(keys)) return [];
    const unique = [...new Set(keys.map(k => k?.trim()).filter(Boolean))];
    return unique.slice(0, 6); // Hard cap: max 6 keywords per entry to prevent keyword bloat
}

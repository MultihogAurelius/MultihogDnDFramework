import { multihogFetch } from './api-fetch.js';
import { getRequestHeaders } from '../../script.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { MULTIHOG_COMPONENTS } from './schema-registry.js';
import { getDungeonMapAttachment } from '../extensions/multihog/dungeon-reality.js';
import { isSkeletonEntry } from '../extensions/multihog/src/state/lore-entry-role.js';

// Enumerable symbols survive UI object spreads but never JSON exports or persistence.
const MANIFEST_TARGET = Symbol('manifest-scope-target');
export function readManifestPinTarget(item) {
    const target = item?.[MANIFEST_TARGET];
    return target?.id === item?.id ? target : null;
}

/** Read acknowledged ownership. Names and pending editor values are not scope selectors. */
export function readCampaignLoreContext() {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId) return null;
    const config = readStateComponent(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
        { chatId: identity.chatId, fields: ['lorebookScopeId'] });
    return { chatId: identity.chatId, scopeId: config.value.lorebookScopeId || identity.chatId,
        signal: getChatViewSignal() };
}

function campaignLoreReader({ getContext = readCampaignLoreContext,
    request = multihogFetch, headers = getRequestHeaders } = {}) {
    const context = getContext();
    if (!context) return null;
    const assertCurrent = () => {
        const current = getContext();
        if (context.signal?.aborted || current?.chatId !== context.chatId || current?.scopeId !== context.scopeId) {
            throw Object.assign(new Error('The campaign changed while reading its lore.'), { code: 'CAMPAIGN_CHANGED' });
        }
    };
    const post = async (endpoint, body) => {
        const response = await request(endpoint, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`Lorebook read failed (HTTP ${response.status}).`);
        const result = await response.json();
        assertCurrent();
        return result;
    };
    return { post, scopeId: context.scopeId, context: Object.freeze({ ...context }) };
}

/** Counts and selectors inspect labels/roles without downloading inactive bodies. */
export async function readCampaignLoreCatalog(options = {}) {
    const reader = campaignLoreReader(options);
    if (!reader) return { books: [], entries: [] };
    const catalog = await reader.post('/api/worldinfo/catalog', { scopeId: reader.scopeId });
    if (!Array.isArray(catalog.entries) || !Array.isArray(catalog.books)) throw new Error('Incomplete lore catalog.');
    return catalog;
}

/** Body selection is constrained to an inspected scope catalog, with one navigation fence. */
export async function readCampaignLoreSelection(selectIds, options = {}) {
    const reader = campaignLoreReader(options);
    if (!reader) return { catalog: [], state: {}, rows: [] };
    const catalog = await reader.post('/api/worldinfo/catalog', { scopeId: reader.scopeId, includeScopeState: true });
    if (!Array.isArray(catalog.entries) || !catalog.scopeState?.value) throw new Error('Incomplete lore catalog.');
    const byId = new Map(catalog.entries.map(row => [row.id, row]));
    if (byId.size !== catalog.entries.length) throw new Error('Duplicate lore catalog IDs.');
    const state = catalog.scopeState.value;
    const ids = selectIds(catalog.entries, state);
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
        throw new Error('Lore body selection must contain unique scoped identities.');
    }
    if (!ids.length) return { catalog: catalog.entries, state, rows: [] };
    const { entries } = await reader.post('/api/worldinfo/entries/read', { ids });
    const rows = new Map((entries || []).map(row => [row.id, row]));
    if (!Array.isArray(entries) || entries.length !== ids.length || rows.size !== ids.length
        || ids.some(id => !rows.has(id) || rows.get(id).category !== byId.get(id).category
            || rows.get(id).entry?.comment !== byId.get(id).label
            || isSkeletonEntry(rows.get(id).entry) !== Boolean(byId.get(id).isSkeleton))) {
        throw new Error('Lore entries changed while reading the catalog. Refresh before editing.');
    }
    return { catalog: catalog.entries, state, rows: ids.map(id => rows.get(id)) };
}

/** Inspect membership before reading a single body; display names never select ownership. */
export async function readCampaignLoreEntry(id, category, options = {}) {
    return readScopedLoreEntry(id, category, options, false);
}

/** An editor inspects one current row and its book/scope revisions, never a catalog callback. */
export async function readCampaignLoreEditEntry(id, category, options = {}) {
    return readScopedLoreEntry(id, category, options, true);
}

async function readScopedLoreEntry(id, category, options, inspectEdit) {
    if (typeof id !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id)) {
        throw new TypeError('A compact lore identity is required.');
    }
    const reader = campaignLoreReader(options);
    if (!reader) return null;
    const catalog = await reader.post('/api/worldinfo/catalog', { scopeId: reader.scopeId, includeScopeState: true });
    if (!Array.isArray(catalog.entries) || !catalog.scopeState?.value) throw new Error('Incomplete lore catalog.');
    const matches = catalog.entries.filter(row => row.id === id);
    if (matches.length > 1) throw new Error('Duplicate lore catalog IDs.');
    const selected = matches[0];
    const skeleton = inspectEdit && options.skeleton === true;
    if (!selected || selected.category !== category || Boolean(selected.isSkeleton) !== skeleton) return null;
    const result = await reader.post('/api/worldinfo/entries/read', { ids: [id],
        ...(inspectEdit ? { scopeId: reader.scopeId, includeEditTargets: true } : {}) });
    if (!Array.isArray(result.entries) || result.entries.length !== 1 || result.entries[0].id !== id
        || result.entries[0].category !== category || !result.entries[0].entry
        || isSkeletonEntry(result.entries[0].entry) !== skeleton) throw new Error('Lore entry changed while reading its catalog.');
    const row = result.entries[0];
    const state = catalog.scopeState.value;
    let target;
    if (inspectEdit) {
        const inspected = result.targets?.[0];
        if (!Number.isSafeInteger(catalog.scopeState.revision) || catalog.scopeState.revision < 0
            || !Array.isArray(result.targets) || result.targets.length !== 1 || inspected?.id !== id
            || inspected.revision !== row.revision
            || !['revision', 'bookId', 'bookRevision'].every(key => Number.isSafeInteger(inspected[key]) && inspected[key] > 0)) {
            throw new Error('Lore entry has no valid inspected revisions. Reopen before editing.');
        }
        target = Object.freeze({ ...reader.context, id, revision: catalog.scopeState.revision,
            entryRevision: inspected.revision, bookId: inspected.bookId, bookRevision: inspected.bookRevision });
    }
    return { id, book: row.book, label: row.entry.comment || selected.label || id,
        path: row.path || row.entry.comment || selected.label || id,
        fields: row.fields || [], renderedCore: row.renderedCore || '',
        content: row.entry.content || '', keys: row.entry.key || [],
        has_dungeon_map: Boolean(row.hasMap ?? getDungeonMapAttachment(row.entry)),
        ...(inspectEdit ? { [MANIFEST_TARGET]: target } : {}),
        is_active: [...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []),
            ...(state.pinnedRouterKeys || [])].includes(id) };
}

/** Manifest inspection is read-only, including pinned-entry display. */
export async function readCampaignLoreManifest(options = {}) {
    const reader = campaignLoreReader(options);
    if (!reader) return [];
    const { post } = reader;
    const catalog = await post('/api/worldinfo/catalog', { scopeId: reader.scopeId, includeScopeState: true });
    if (!Array.isArray(catalog.entries) || !catalog.scopeState?.value) throw new Error('Incomplete lore catalog.');
    if (!Number.isSafeInteger(catalog.scopeState.revision) || catalog.scopeState.revision < 0) throw new Error('Lore manifest has no inspected scope revision.');
    const ids = catalog.entries.map(row => row.id);
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate lore catalog IDs.');
    if (!ids.length) return [];
    const { entries, targets } = await post('/api/worldinfo/entries/read', { ids, scopeId: reader.scopeId, includeEditTargets: true });
    const rows = new Map((entries || []).map(row => [row.id, row]));
    if (rows.size !== ids.length || entries.length !== ids.length || ids.some(id => !rows.has(id))) {
        throw new Error('Lore entries changed while reading the catalog. Refresh before editing.');
    }
    const editTargets = new Map((targets || []).map(target => [target.id, target]));
    if (!Array.isArray(targets) || editTargets.size !== ids.length || targets.length !== ids.length
        || ids.some(id => { const target = editTargets.get(id); return !target || target.revision !== rows.get(id).revision
            || !['revision', 'bookId', 'bookRevision'].every(key => Number.isSafeInteger(target[key]) && target[key] > 0); })) {
        throw new Error('Lore manifest has no valid inspected entry revisions.');
    }
    const state = catalog.scopeState.value;
    const pinned = new Set(state.pinnedRouterKeys || []);
    const active = new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...pinned]);
    return ids.map(id => {
        const row = rows.get(id);
        return { id, book: row.book, uid: String(row.entry.uid), category: row.category,
            isSkeleton: isSkeletonEntry(row.entry),
            label: row.entry.comment || row.entry.key?.[0] || id,
            path: row.path || row.entry.comment || row.entry.key?.[0] || id,
            fields: row.fields || [], renderedCore: row.renderedCore || '',
            keys: row.entry.key || [], content: row.entry.content,
            is_active: active.has(id), is_pinned: pinned.has(id),
            has_dungeon_map: Boolean(row.hasMap ?? getDungeonMapAttachment(row.entry)),
            [MANIFEST_TARGET]: Object.freeze({ ...reader.context, id, revision: catalog.scopeState.revision,
                entryRevision: editTargets.get(id).revision, bookId: editTargets.get(id).bookId, bookRevision: editTargets.get(id).bookRevision }) };
    });
}

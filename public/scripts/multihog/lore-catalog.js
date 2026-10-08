import { getRequestHeaders } from '../../script.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { MULTIHOG_COMPONENTS } from './schema-registry.js';
import { getDungeonMapAttachment } from '../extensions/multihog/dungeon-reality.js';

/** Read acknowledged ownership. Names and pending editor values are not scope selectors. */
export function readCampaignLoreContext() {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId) return null;
    const config = readStateComponent(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
        { chatId: identity.chatId, fields: ['lorebookScopeId'] });
    return { chatId: identity.chatId, scopeId: config.value.lorebookScopeId || identity.chatId,
        signal: getChatViewSignal() };
}

/** Manifest inspection is read-only, including pinned-entry display. */
export async function readCampaignLoreManifest({ getContext = readCampaignLoreContext,
    request = fetch, headers = getRequestHeaders } = {}) {
    const context = getContext();
    if (!context) return [];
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
    const catalog = await post('/api/worldinfo/catalog', { scopeId: context.scopeId, includeScopeState: true });
    if (!Array.isArray(catalog.entries) || !catalog.scopeState?.value) throw new Error('Incomplete lore catalog.');
    const ids = catalog.entries.map(row => row.id);
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate lore catalog IDs.');
    if (!ids.length) return [];
    const { entries } = await post('/api/worldinfo/entries/read', { ids });
    const rows = new Map((entries || []).map(row => [row.id, row]));
    if (rows.size !== ids.length || entries.length !== ids.length || ids.some(id => !rows.has(id))) {
        throw new Error('Lore entries changed while reading the catalog. Refresh before editing.');
    }
    const state = catalog.scopeState.value;
    const pinned = new Set(state.pinnedRouterKeys || []);
    const active = new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...pinned]);
    return ids.map(id => {
        const row = rows.get(id);
        return { id, book: row.book, uid: String(row.entry.uid),
            label: row.entry.comment || row.entry.key?.[0] || id,
            keys: row.entry.key || [], content: row.entry.content,
            is_active: active.has(id), is_pinned: pinned.has(id),
            has_dungeon_map: Boolean(getDungeonMapAttachment(row.entry)) };
    });
}

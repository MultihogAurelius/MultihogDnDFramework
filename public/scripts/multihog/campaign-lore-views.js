import { multihogFetch } from './api-fetch.js';
import { getRequestHeaders } from '../../script.js';
import { readCampaignLoreContext } from './lore-catalog.js';

/** Read-only views carry one navigation fence; no current-chat fallback after a yield. */
export function createCampaignLoreViews({ context = readCampaignLoreContext, request = multihogFetch, headers = getRequestHeaders } = {}) {
    async function read(kind) {
        const target = context();
        if (!target) return kind === 'maps' ? { sites: [], currentLocation: '' } : { entries: [] };
        const assertCurrent = () => {
            const live = context();
            if (target.signal?.aborted || live?.chatId !== target.chatId || live?.scopeId !== target.scopeId) {
                throw Object.assign(new Error('The campaign changed while reading its lore view.'), { code: 'CAMPAIGN_CHANGED' });
            }
        };
        let result;
        try {
            const response = await request(kind === 'maps' ? '/api/multihog/maps/list' : '/api/multihog/lore/present-npcs',
                { method: 'POST', headers: headers(), body: JSON.stringify({ chatId: target.chatId }) });
            result = await response.json();
            if (!response.ok) throw Object.assign(new Error(result.error || 'Campaign lore view failed.'), { code: result.code });
        } catch (error) { assertCurrent(); throw error; }
        assertCurrent();
        if (result.chatId !== target.chatId || result.scopeId !== target.scopeId || !Number.isSafeInteger(result.chatRevision) || result.chatRevision < 1) {
            throw new Error('Invalid campaign lore view identity.');
        }
        const rows = kind === 'maps' ? result.sites : result.entries;
        if (!Array.isArray(rows)) throw new Error('Invalid campaign lore view rows.');
        const ids = rows.map(row => kind === 'maps' ? row?.entryId : row?.id);
        if (new Set(ids).size !== ids.length || ids.some(id => !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id))
            || (kind === 'maps' ? typeof result.currentLocation !== 'string' || rows.some(row => !row.document || typeof row.document !== 'object'
                || Array.isArray(row.document) || !Number.isSafeInteger(row.bookRevision) || row.bookRevision < 1 || typeof row.siteRoot !== 'string' || !row.siteRoot)
                : rows.some(row => typeof row.label !== 'string' || typeof row.content !== 'string'))) {
            throw new Error('Invalid campaign lore view rows.');
        }
        return result;
    }
    return { maps: () => read('maps'), presentNpcs: async () => (await read('present')).entries };
}

const views = createCampaignLoreViews();
export const readCampaignMaps = () => views.maps();
export const readPresentSceneNpcs = () => views.presentNpcs();

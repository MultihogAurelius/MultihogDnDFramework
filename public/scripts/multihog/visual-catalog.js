import { readCampaignLoreCatalog, readCampaignLoreContext } from './lore-catalog.js';

/** Fence a scan across every asynchronous read, not merely each individual request. */
export function captureVisualScan({ getContext = readCampaignLoreContext } = {}) {
    const currentContext = getContext();
    if (!currentContext) return null;
    const context = { ...currentContext };
    return () => {
        const current = getContext();
        if (context.signal?.aborted || current?.chatId !== context.chatId || current?.scopeId !== context.scopeId) {
            throw Object.assign(new Error('The campaign changed during its visual scan.'), { code: 'CAMPAIGN_CHANGED' });
        }
    };
}

/** Automatic art scans need scoped IDs and labels, never whole books or inactive bodies. */
export async function readScopedVisualCatalog(category, { readCatalog = readCampaignLoreCatalog, getContext = readCampaignLoreContext } = {}) {
    if (!['NPC', 'LOC'].includes(category)) throw new TypeError('A visual lore category is required.');
    const assertCurrent = captureVisualScan({ getContext });
    if (!assertCurrent) return [];
    const catalog = await readCatalog();
    assertCurrent();
    if (!Array.isArray(catalog.entries)) throw new Error('Incomplete visual lore catalog.');
    const ids = new Set();
    return catalog.entries.filter(row => row.category === category && !row.isSkeleton).map(row => {
        if (typeof row.id !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(row.id)
            || typeof row.label !== 'string' || !row.label.trim() || ids.has(row.id)) throw new Error('Invalid or duplicate visual lore identity.');
        ids.add(row.id);
        return { id: row.id, label: row.label, selector: { kind: category === 'NPC' ? 'npc' : 'location', entryId: row.id } };
    });
}

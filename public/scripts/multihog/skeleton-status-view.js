import { readCampaignLoreCatalog, readCampaignLoreContext } from './lore-catalog.js';
import { isSkeletonEntry } from '../extensions/multihog/src/state/lore-entry-role.js';
import { createCoalescedRefresh } from '../extensions/multihog/src/ui/panel/refresh-coalescer.js';

/** Presentation only; scope identity and catalog ownership come from committed lore. */
export function createSkeletonStatusRenderer({ readCatalog = readCampaignLoreCatalog,
    readContext = readCampaignLoreContext,
    readElement = () => document.getElementById('rpg_world_progression_skeleton_status') } = {}) {
    return createCoalescedRefresh(async () => {
        const element = readElement();
        if (!element) return;
        const context = readContext();
        const isCurrent = () => {
            const current = readContext();
            return element === readElement() && !context?.signal?.aborted
                && current?.chatId === context?.chatId && current?.scopeId === context?.scopeId;
        };
        try {
            const catalog = await readCatalog();
            if (!isCurrent()) return;
            const entries = catalog.entries.filter(isSkeletonEntry);
            const count = category => entries.filter(entry => entry.category === category).length;
            const locations = count('LOC'), factions = count('FAC'), conflicts = count('EVENT');
            const total = locations + factions + conflicts;
            element.textContent = total
                ? `${total} macro skeleton entries in this campaign (LOC: ${locations}, FAC: ${factions}, CONFLICT: ${conflicts})`
                : 'No skeleton generated.';
        } catch (error) {
            if (error?.code !== 'CAMPAIGN_CHANGED' && isCurrent()) element.textContent = 'Skeleton status unavailable.';
        }
    });
}

export const updateSkeletonStatus = createSkeletonStatusRenderer();

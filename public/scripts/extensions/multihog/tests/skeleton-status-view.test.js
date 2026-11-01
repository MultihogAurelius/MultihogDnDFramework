import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreCatalog: vi.fn(), readCampaignLoreContext: vi.fn() }));
import { createSkeletonStatusRenderer } from '../../../multihog/skeleton-status-view.js';

function fixture() {
    let element = { textContent: 'initial' }, context = { chatId: 'chat-a', scopeId: 'scope-a' };
    const readCatalog = vi.fn(async () => ({ entries: [] }));
    const refresh = createSkeletonStatusRenderer({ readCatalog, readContext: () => context, readElement: () => element });
    return { refresh, readCatalog, node: element, setElement: value => { element = value; }, setContext: value => { context = value; } };
}

describe('direct skeleton status owner', () => {
    it('counts only scoped skeleton categories and never requests bodies', async () => {
        const f = fixture();
        f.readCatalog.mockResolvedValue({ entries: [{ category: 'LOC', isSkeleton: true }, { category: 'FAC', isSkeleton: true },
            { category: 'EVENT', isSkeleton: true }, { category: 'LOC' }, { category: 'NPC', isSkeleton: true }] });
        await f.refresh();
        expect(f.node.textContent).toBe('3 macro skeleton entries in this campaign (LOC: 1, FAC: 1, CONFLICT: 1)');
        expect(f.readCatalog).toHaveBeenCalledWith();
    });

    it.each(['context', 'element'])('cannot publish a pending catalog after its %s changes', async change => {
        const f = fixture(); let resolve;
        f.readCatalog.mockImplementation(() => new Promise(done => { resolve = done; }));
        const refreshing = f.refresh();
        if (change === 'context') f.setContext({ chatId: 'chat-b', scopeId: 'scope-b' });
        else f.setElement({ textContent: 'new panel' });
        resolve({ entries: [] }); await refreshing;
        expect(f.node.textContent).toBe('initial');
    });

    it('shows current read failures, but leaves a navigated scene untouched', async () => {
        const f = fixture(); f.readCatalog.mockRejectedValue(new Error('HTTP 503'));
        await f.refresh(); expect(f.node.textContent).toBe('Skeleton status unavailable.');
        f.node.textContent = 'new campaign';
        f.readCatalog.mockRejectedValue(Object.assign(new Error('navigation'), { code: 'CAMPAIGN_CHANGED' }));
        await f.refresh(); expect(f.node.textContent).toBe('new campaign');
    });

    it('does no work before mount and serializes overlapping refreshes', async () => {
        const f = fixture(); f.setElement(null); await f.refresh(); expect(f.readCatalog).not.toHaveBeenCalled();
        f.setElement(f.node); let resolve;
        f.readCatalog.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const first = f.refresh(), second = f.refresh();
        expect(f.readCatalog).toHaveBeenCalledOnce();
        resolve({ entries: [] }); await Promise.all([first, second]);
        expect(f.readCatalog).toHaveBeenCalledTimes(2); expect(f.node.textContent).toBe('No skeleton generated.');
    });
});

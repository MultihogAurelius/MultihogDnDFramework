import { describe, expect, it, vi } from 'vitest';
import { createLifecycleFeed, summarizeLifecycleBatch } from '../../../multihog/lifecycle-client.js';

const event = (sequence, type = 'campaign:changed', chatId = 'chat-1') => ({
    sequence, type, chatId, mutationId: `mutation-${sequence}`, componentRevisions: { tracker: sequence },
});
const page = (events, overrides = {}) => ({ events, cursor: events.at(-1)?.sequence || 0,
    head: events.at(-1)?.sequence || 0, resetRequired: false, hasMore: false, ...overrides });

function setup(options = {}) {
    const deps = { readPage: vi.fn(), onEvents: vi.fn(), onReset: vi.fn(), onError: vi.fn(),
        schedule: vi.fn(() => 1), unschedule: vi.fn(), ...options };
    const feed = createLifecycleFeed(deps);
    feed.start();
    return { feed, deps };
}

describe('committed lifecycle subscriber', () => {
    it('serializes pages and advances only after adoption, without browser storage', async () => {
        let release;
        const { feed, deps } = setup({ cursor: 10 });
        deps.readPage.mockResolvedValue(page([event(11), event(12)]));
        deps.onEvents.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const first = feed.poll();
        await Promise.resolve();
        const second = feed.poll();
        expect(deps.readPage).toHaveBeenCalledTimes(1);
        expect(feed.cursor).toBe(10);
        release();
        await Promise.all([first, second]);
        expect(feed.cursor).toBe(12);
        expect(deps.readPage.mock.calls[0][0]).toBe(10);
    });

    it('reloads authoritative state after a retention gap, never replays missing mutations', async () => {
        const { feed, deps } = setup({ cursor: 5 });
        deps.readPage.mockResolvedValue(page([], { cursor: 200, head: 200, resetRequired: true }));
        deps.onReset.mockResolvedValue(201);
        await feed.poll();
        expect(deps.onReset).toHaveBeenCalledOnce();
        expect(deps.onEvents).not.toHaveBeenCalled();
        expect(feed.cursor).toBe(201);
    });

    it('retains the cursor across network or consumer failure and retries serially', async () => {
        const { feed, deps } = setup({ cursor: 8 });
        deps.readPage.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(page([event(9)]));
        await feed.poll();
        expect(feed.cursor).toBe(8);
        deps.onEvents.mockRejectedValueOnce(new Error('temporary refresh error'));
        await feed.poll();
        expect(feed.cursor).toBe(8);
        await feed.poll();
        expect(feed.cursor).toBe(9);
        expect(deps.onError).toHaveBeenCalledTimes(1);
    });

    it('stops on overlapping local edits instead of rebasing or repeating a toast', async () => {
        const { feed, deps } = setup();
        deps.readPage.mockResolvedValue(page([event(1)]));
        deps.onEvents.mockRejectedValue(Object.assign(new Error('reload'), { code: 'REVISION_CONFLICT' }));
        await feed.poll();
        await feed.poll();
        expect(feed.cursor).toBe(0);
        expect(deps.onError).toHaveBeenCalledOnce();
    });

    it('rejects duplicate/out-of-order pages and cancels a stopped request', async () => {
        const { feed, deps } = setup({ cursor: 4 });
        deps.readPage.mockResolvedValue(page([event(4), event(5)]));
        await feed.poll();
        expect(deps.onEvents).not.toHaveBeenCalled();
        expect(feed.cursor).toBe(4);
        let signal;
        let release;
        deps.readPage.mockImplementation((_after, abortSignal) => {
            signal = abortSignal;
            return new Promise(resolve => { release = resolve; });
        });
        const pending = feed.poll();
        feed.stop();
        expect(signal.aborted).toBe(true);
        release(page([event(5)]));
        await pending;
        expect(feed.cursor).toBe(4);
    });

    it('filters immutable chat identities but includes global and truly unscoped lore changes', () => {
        const scoped = { ...event(3, 'lore:changed', null), payload: { scopeId: 'orphan' } };
        const events = [event(1), event(2, 'campaign:changed', 'chat-2'), scoped,
            event(4, 'global:changed', null), event(5, 'lore:changed', null), event(6, 'generation:queued')];
        const summary = summarizeLifecycleBatch(events, 'chat-1');
        expect(summary.events.map(item => item.sequence)).toEqual([1, 4, 5, 6]);
        expect(summary).toMatchObject({ refresh: true, loreChanged: true });
    });
});

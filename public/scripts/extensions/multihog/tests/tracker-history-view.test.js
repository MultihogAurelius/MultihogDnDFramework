import { expect, it, vi } from 'vitest';
import { createTrackerHistorySnapshot, trackerHistoryCursor, moveTrackerHistoryCursor } from '../../../multihog/tracker-history-view.js';
import { readTrackerDisplayState } from '../../../multihog/tracker-display-state.js';
import { createTrackerHistorySelection } from '../../../multihog/tracker-history-selection.js';

const metadata = { chatId: 'A', revision: 3, epoch: 2 };
const payload = () => ({ memoHistory: ['Prior', 'Older'], dungeonMapHistory: [{ maps: [{ publicId: 'LOC:3', map: 'old occupancy' }] }, null] });

it('publishes deeply immutable, detached history once without repairing or writing its source', () => {
    const source = payload(), view = createTrackerHistorySnapshot(source, metadata);
    source.memoHistory[0] = 'Changed source'; source.dungeonMapHistory[0].maps[0].map = 'Changed source';
    expect(view.memos).toEqual(['Prior', 'Older']); expect(view.maps[0].maps[0].map).toBe('old occupancy');
    expect(() => view.maps[0].maps.push({})).toThrow(); expect(() => { view.memos[0] = 'mutate'; }).toThrow();
    expect(createTrackerHistorySnapshot(undefined, metadata).memos).toEqual([]);
});

it('rejects mismatched, over-limit and malformed memo/map history rather than padding or truncating it', () => {
    for (const value of [null, {}, { memoHistory: ['one'], dungeonMapHistory: [] },
        { memoHistory: [false], dungeonMapHistory: [null] }, { memoHistory: ['one'], dungeonMapHistory: [[]] },
        { memoHistory: Array(11).fill('memo'), dungeonMapHistory: Array(11).fill(null) }]) {
        expect(() => createTrackerHistorySnapshot(value, metadata)).toThrow('invalid bounded view');
    }
});

it('bounds cursor navigation to LIVE and the inspected records and refuses stale history', () => {
    const history = createTrackerHistorySnapshot(payload(), metadata);
    expect(moveTrackerHistoryCursor(history, -1, 1)).toBe(0); expect(moveTrackerHistoryCursor(history, 0, -1)).toBe(-1);
    expect(moveTrackerHistoryCursor(history, 1, 1)).toBe(1); expect(trackerHistoryCursor(history, 9)).toBe(-1);
    expect(moveTrackerHistoryCursor({ ...history, stale: true }, 0, 1)).toBe(-1);
    expect(trackerHistoryCursor({ ...history, stale: true }, 0)).toBe(-1);
    expect(() => moveTrackerHistoryCursor(history, 0, 2)).toThrow('one step');
});

it('unloaded, failed and loading chat views expose no previous campaign content and perform no reads', () => {
    for (const state of ['unloaded', 'failed', 'loading']) {
        const read = vi.fn(), history = vi.fn();
        const view = readTrackerDisplayState({ identity: () => ({ state, chatId: 'Previous' }), read, history, layout: true });
        expect(view.chatId).toBeNull(); expect(view.tracker.currentMemo).toBe('');
        expect(read).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
    }
});

it('reads only the owning memo/history fields, adding explicit layout and quest slices when rendering cards', () => {
    const rows = { tracker: { currentMemo: 'Acknowledged', lastDelta: 'Delta', quests: [], combatDefeatedUi: [] },
        'campaign-config': { syspromptModules: { quests: false } }, 'global-config': { xpBarAtBottom: true, panelLayoutMode: 'tabs' } };
    const read = vi.fn((component, { fields }) => ({ scopeId: component === 'global-config' ? 'current' : 'A', revision: 3,
        value: Object.fromEntries(fields.map(key => [key, rows[component][key]])) }));
    const history = vi.fn(() => createTrackerHistorySnapshot(payload(), metadata)), identity = () => ({ state: 'loaded', chatId: 'A' });
    const raw = readTrackerDisplayState({ read, history, identity }); expect(raw.tracker.currentMemo).toBe('Acknowledged');
    expect(read.mock.calls).toEqual([['tracker', { chatId: 'A', fields: ['currentMemo', 'lastDelta'] }]]);
    read.mockClear(); const cards = readTrackerDisplayState({ read, history, identity, layout: true });
    expect(cards.config).toEqual({ xpBarAtBottom: true, panelLayoutMode: 'tabs', syspromptModules: { quests: false } });
    expect(read.mock.calls.map(([component]) => component)).toEqual(['tracker', 'campaign-config', 'global-config']);
    expect(() => readTrackerDisplayState({ read, history: () => ({ chatId: 'Foreign' }), identity })).toThrow('campaign changed');
});

it('selection and map overlays are bound to the immutable view, including replacements at the same revision', () => {
    let records = createTrackerHistorySnapshot(payload(), metadata);
    const fence = new AbortController(), selection = createTrackerHistorySelection({ identity: () => ({ state: 'loaded', chatId: 'A' }),
        history: () => records, signal: () => fence.signal });
    expect(selection.select(records, 0)).toEqual({ index: 0, overlay: records.maps[0] });
    expect(selection.read({ ...records }).index).toBe(0);
    records = createTrackerHistorySnapshot(payload(), metadata);
    expect(selection.read()).toEqual({ index: -1, overlay: null });
    selection.select(records, 1); expect(selection.read().overlay).toBeNull();
    records = { ...records, stale: true }; expect(selection.read().index).toBe(-1);
    expect(() => selection.select(records, 0)).toThrow('Reload Tracker history');
});

it('navigation and same-chat reload revoke selected history even if no read occurred during the switch', () => {
    let records = createTrackerHistorySnapshot(payload(), metadata), target = { state: 'loaded', chatId: 'A' }, fence = new AbortController();
    const selection = createTrackerHistorySelection({ identity: () => target, history: () => records, signal: () => fence.signal });
    selection.select(records, 0); fence.abort(); fence = new AbortController();
    expect(selection.read()).toEqual({ index: -1, overlay: null });
    selection.select(records, 0); target = { state: 'failed', chatId: 'B' };
    expect(selection.read()).toEqual({ index: -1, overlay: null });
    target = { state: 'loaded', chatId: 'B' }; records = createTrackerHistorySnapshot(payload(), { ...metadata, chatId: 'B', epoch: 3 });
    expect(selection.read().index).toBe(-1); expect(() => selection.select({ ...records, chatId: 'A' }, 0)).toThrow('campaign changed');
});

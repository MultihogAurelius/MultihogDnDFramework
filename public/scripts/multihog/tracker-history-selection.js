import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readTrackerHistoryView } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { trackerHistoryCursor } from './tracker-history-view.js';

const LIVE = Object.freeze({ index: -1, overlay: null });
/** Ephemeral UI selection. A different immutable history view always returns to LIVE. */
export function createTrackerHistorySelection({ identity = getChatIdentity, history = readTrackerHistoryView, signal = getChatViewSignal } = {}) {
    let selected = null;
    function reset() { selected = null; return LIVE; }
    function inspect(view) {
        const target = identity();
        if (target.state !== 'loaded' || !target.chatId) return null;
        const records = view || history({ chatId: target.chatId });
        if (records.chatId !== target.chatId) throw new Error('The Tracker history selection campaign changed.');
        return records;
    }
    function read(view) {
        const records = inspect(view);
        if (!records || !selected || selected.signal.aborted || records.stale || selected.chatId !== records.chatId || selected.revision !== records.revision
            || selected.epoch !== records.epoch || selected.memos !== records.memos || selected.maps !== records.maps
            || trackerHistoryCursor(records, selected.index) === -1) return reset();
        return Object.freeze({ index: selected.index, overlay: records.maps[selected.index] });
    }
    return { reset, read, select(view, index) {
        if (index === -1) return reset();
        const records = inspect(view);
        if (!records || trackerHistoryCursor(records, index) !== index) throw new Error('Reload Tracker history before selecting a snapshot.');
        const fence = signal();
        if (fence.aborted) throw new Error('The Tracker history selection campaign changed.');
        selected = { chatId: records.chatId, revision: records.revision, epoch: records.epoch, memos: records.memos, maps: records.maps, index, signal: fence };
        return read(records);
    } };
}

const selection = createTrackerHistorySelection();
export const resetTrackerHistorySelection = () => selection.reset();
export const getTrackerHistoryIndex = view => selection.read(view).index;
export const getTrackerHistoryMapOverlay = () => selection.read().overlay;
export const selectTrackerHistoryIndex = (view, index) => selection.select(view, index);

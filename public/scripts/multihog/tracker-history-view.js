/** Bounded presentation cache of database history, never a writable settings document. */
export function createTrackerHistorySnapshot(history = { memoHistory: [], dungeonMapHistory: [] }, { chatId, revision, epoch }) {
    if (!history || !Array.isArray(history.memoHistory) || !Array.isArray(history.dungeonMapHistory)
        || history.memoHistory.length > 10 || history.memoHistory.length !== history.dungeonMapHistory.length
        || history.memoHistory.some(memo => typeof memo !== 'string')
        || history.dungeonMapHistory.some(map => map !== null && (!map || typeof map !== 'object' || Array.isArray(map)))
        || typeof chatId !== 'string' || !Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(epoch)) {
        throw new Error('Tracker history returned an invalid bounded view.');
    }
    const snapshot = JSON.parse(JSON.stringify({ chatId, revision, epoch, memos: history.memoHistory, maps: history.dungeonMapHistory }));
    const freeze = value => {
        if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
        return value;
    };
    return freeze(snapshot);
}

export function trackerHistoryCursor(history, index) {
    return !history.stale && Number.isInteger(index) && index >= 0 && index < history.memos.length ? index : -1;
}

export function moveTrackerHistoryCursor(history, index, direction) {
    if (![1, -1].includes(direction)) throw new TypeError('History direction must be one step.');
    if (history.stale) return -1;
    return Math.max(-1, Math.min(history.memos.length - 1, trackerHistoryCursor(history, index) + direction));
}

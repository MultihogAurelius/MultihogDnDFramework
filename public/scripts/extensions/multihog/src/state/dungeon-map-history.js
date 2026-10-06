/**
 * Read-only SQLite history views. Browsing never changes live occupancy.
 */

export function ensureDungeonMapHistory(settings) {
    if (!settings || typeof settings !== 'object') return [];
    if (!Array.isArray(settings.dungeonMapHistory)) settings.dungeonMapHistory = [];
    const memoLen = Array.isArray(settings.memoHistory) ? settings.memoHistory.length : 0;
    while (settings.dungeonMapHistory.length < memoLen) settings.dungeonMapHistory.push(null);
    if (settings.dungeonMapHistory.length > memoLen) settings.dungeonMapHistory.length = memoLen;
    return settings.dungeonMapHistory;
}

export function getDungeonMapHistoryEntry(settings, index) {
    ensureDungeonMapHistory(settings);
    if (index == null || index < 0) return null;
    return settings.dungeonMapHistory[index] ?? null;
}

/** SQLite's internal sequence is not part of session changesets. Keep the
 * acknowledged high-water mark in an ordinary recovery-owned row as well. */
export function loreEntryHighWater(database) {
    const recorded = Number(database.prepare("SELECT value FROM lorebook_metadata WHERE key = 'entry-id-high-water'").get()?.value || 0);
    const sequence = Number(database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'entries'").get()?.seq || 0);
    const live = Number(database.prepare('SELECT coalesce(max(id), 0) AS id FROM entries').get().id);
    return Math.max(recorded, sequence, live);
}

/** Caller owns BEGIN IMMEDIATE. Reservations can belong to historical effects
 * even when no current entry row remains. They are never reused. */
export function reserveLoreEntryIds(database, count, preferredId = null) {
    if (!database.isTransaction || !Number.isSafeInteger(count) || count < 1) throw new TypeError('Lore ID reservation requires a write transaction and a positive count.');
    const high = loreEntryHighWater(database);
    const first = count === 1 && Number.isSafeInteger(preferredId) && preferredId > high ? preferredId : high + 1;
    const last = first + count - 1;
    if (!Number.isSafeInteger(last)) throw new RangeError('Lore entry ID space is exhausted.');
    database.prepare("INSERT INTO lorebook_metadata(key, value) VALUES ('entry-id-high-water', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(last));
    return Array.from({ length: count }, (_, index) => first + index);
}

export const HISTORY_RETENTION_BYTES = 16 * 1024 * 1024;

/** Shared physical quota: blobs can be referenced by either undo or redo. */
export function removeUnreferencedHistoryBlobs(database) {
    database.exec(`DELETE FROM history_blobs WHERE checksum NOT IN (
        SELECT memo_checksum FROM campaign_history
        UNION SELECT map_checksum FROM campaign_history WHERE map_checksum IS NOT NULL
        UNION SELECT memo_checksum FROM campaign_redo
        UNION SELECT map_checksum FROM campaign_redo WHERE map_checksum IS NOT NULL
    )`);
}

export function pruneHistoryWithinTransaction(database, limit = HISTORY_RETENTION_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > HISTORY_RETENTION_BYTES) {
        throw new RangeError('History retention must be between 0 and 16 MB.');
    }
    removeUnreferencedHistoryBlobs(database);
    const countBytes = () => Number(database.prepare(
        'SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes FROM history_blobs',
    ).get().bytes);
    let bytes = countBytes();
    if (bytes <= limit) return bytes;
    const rows = database.prepare(`SELECT 'campaign_history' AS tableName, campaign_key AS campaignKey,
        position, created_at AS createdAt FROM campaign_history
        UNION ALL SELECT 'campaign_redo', campaign_key, position, created_at FROM campaign_redo
        ORDER BY createdAt ASC, position DESC, campaignKey ASC, tableName ASC`).all();
    for (const row of rows) {
        if (bytes <= limit) break;
        // tableName is a literal selected above, never a request field.
        database.prepare(`DELETE FROM ${row.tableName} WHERE campaign_key = ? AND position = ?`)
            .run(row.campaignKey, row.position);
        removeUnreferencedHistoryBlobs(database);
        bytes = countBytes();
    }
    return bytes;
}

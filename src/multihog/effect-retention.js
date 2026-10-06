export const VARIANT_EFFECT_RETENTION_BYTES = 16 * 1024 * 1024;

/** Deduplicated non-selected payloads only; selected timeline effects are never pruned. */
export function pruneVariantEffectData(database, limit = VARIANT_EFFECT_RETENTION_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > VARIANT_EFFECT_RETENTION_BYTES) throw new TypeError('Invalid effect retention limit.');
    const rows = database.prepare(`SELECT e.variant_id, e.checksum, e.selected, length(e.effect_json) AS inlineBytes,
        b.raw_bytes AS blobBytes FROM multihog_variant_effect_sets e LEFT JOIN multihog_variant_effect_blobs b
        ON b.checksum = e.checksum WHERE e.raw_bytes > 0 ORDER BY e.created_at, e.variant_id`).all();
    const blobs = new Map();
    let bytes = 0;
    for (const row of rows) {
        if (row.inlineBytes) { if (!row.selected) bytes += Number(row.inlineBytes); continue; }
        if (!blobs.has(row.checksum)) blobs.set(row.checksum, { bytes: Number(row.blobBytes || 0), count: 0, selected: false });
        const blob = blobs.get(row.checksum);
        if (row.selected) blob.selected = true;
        else blob.count++;
    }
    for (const blob of blobs.values()) if (blob.count && !blob.selected) bytes += blob.bytes;
    let pruned = 0;
    for (const row of rows) {
        if (bytes <= limit) break;
        if (row.selected) continue;
        database.prepare(`UPDATE multihog_variant_effect_sets SET effect_json = x'', checksum = '', raw_bytes = 0,
            invalidated_at = coalesce(invalidated_at, ?), updated_at = ? WHERE variant_id = ?`)
            .run(Date.now(), Date.now(), row.variant_id);
        pruned++;
        if (row.inlineBytes) bytes -= Number(row.inlineBytes);
        else {
            const blob = blobs.get(row.checksum);
            if (--blob.count === 0 && !blob.selected) bytes -= blob.bytes;
        }
    }
    database.prepare(`DELETE FROM multihog_variant_effect_blobs WHERE NOT EXISTS (
        SELECT 1 FROM multihog_variant_effect_sets e WHERE e.checksum = multihog_variant_effect_blobs.checksum)`).run();
    return { bytes, pruned };
}

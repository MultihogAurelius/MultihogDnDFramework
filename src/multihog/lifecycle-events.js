const EVENT_LIMIT = 2_000;

/** Record a bounded event in the same transaction as its authoritative mutation. */
export function recordLifecycleEvent(database, {
    type, chatId = null, messageId = null, variantId = null, generationId = null,
    chatRevision = null, componentRevisions = {}, mutationId, payload = {}, now = Date.now(),
}) {
    const available = database.prepare(`SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = 'multihog_lifecycle_events'`).get();
    if (!available) return false;
    database.prepare(`INSERT INTO multihog_lifecycle_events(
        event_type, chat_id, message_id, variant_id, generation_id, chat_revision,
        component_revisions_json, mutation_id, payload_json, committed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        type, chatId, messageId, variantId, generationId, chatRevision,
        JSON.stringify(componentRevisions), mutationId, JSON.stringify(payload), now,
    );
    database.prepare(`DELETE FROM multihog_lifecycle_events WHERE sequence IN (
        SELECT sequence FROM multihog_lifecycle_events ORDER BY sequence DESC LIMIT -1 OFFSET ?
    )`).run(EVENT_LIMIT);
    return true;
}

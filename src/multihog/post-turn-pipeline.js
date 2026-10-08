import crypto from 'node:crypto';

export const POST_TURN_KINDS = Object.freeze([
    'map-and-relationships', 'keyword-activation', 'state-tracker', 'combat-rng',
    'map-updater', 'world-progression', 'map-evolution', 'lorebook-agent', 'lorebook-cleanup', 'world-progression-recheck',
]);

/** Queue the same required graph for a finalized reply and a derived-state rebuild. */
export function queuePostTurnPipeline(database, { runId, chatId, inputRevisions, predecessorJobId, now, payload = {} }) {
    const ids = Object.fromEntries(POST_TURN_KINDS.map(kind => [kind, crypto.randomUUID()]));
    const dependencies = {
        'map-and-relationships': predecessorJobId ? [predecessorJobId] : [],
        'keyword-activation': [ids['map-and-relationships']],
        'state-tracker': [ids['keyword-activation']],
        'combat-rng': [ids['state-tracker']],
        'map-updater': [ids['combat-rng']],
        'world-progression': [ids['combat-rng']],
        'map-evolution': [ids['combat-rng']],
        'lorebook-agent': [ids['map-updater'], ids['world-progression'], ids['map-evolution']],
        'lorebook-cleanup': [ids['lorebook-agent']],
        'world-progression-recheck': [ids['lorebook-cleanup']],
    };
    const insert = database.prepare(`INSERT INTO multihog_generation_jobs(
        id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
        payload_json, attempt_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, 'queued', ?, ?, ?, 0, ?, ?)`);
    const revisions = typeof inputRevisions === 'string' ? inputRevisions : JSON.stringify(inputRevisions || {});
    for (const kind of POST_TURN_KINDS) insert.run(ids[kind], runId, chatId, kind,
        JSON.stringify(dependencies[kind]), revisions, JSON.stringify(payload), now, now);
    return ids;
}

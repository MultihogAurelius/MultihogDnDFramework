import crypto from 'node:crypto';

import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';
import { MAP_TABLES } from '../lorebooks/map-store.js';
import { ENTITY_FIELDS_TABLES } from '../lorebooks/entity-fields.js';
import { MultihogMutationReuseError, MultihogStateError } from './errors.js';

const TABLES = Object.freeze([
    'multihog_evolution_history',
    'chats', 'chat_messages',
    'lorebook_metadata',
    'multihog_generation_profiles', 'multihog_generation_runs', 'multihog_generation_jobs',
    'multihog_narrator_tools',
    'multihog_provider_accounting',
    'multihog_utility_runs', 'multihog_image_jobs', 'multihog_image_media', 'multihog_components', 'multihog_message_variants',
    'multihog_visual_subjects', 'multihog_variant_selection', 'multihog_variant_slots',
    'multihog_stale_waivers', 'multihog_variant_effect_blobs', 'multihog_variant_effect_sets', 'multihog_lifecycle_events',
    'chat_stream_drafts',
    'campaign_history', 'campaign_redo', 'history_blobs',
    'entries', 'entry_keywords', 'lorebooks', 'scope_state', 'scope_books', 'lore_change_sets', ...MAP_TABLES, ...ENTITY_FIELDS_TABLES,
    'mutation_receipts', 'projection_tombstones',
    'multihog_generation_receipts', 'user_commit_ledger',
]);
const MAX_RECEIPTS = 1_000;
const RECEIPT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

function checksum(value) {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Synchronous generation bookkeeping with the same recovery chain as chat writes. */
export function commitGenerationMutation(repository, { mutationId, request, apply }) {
    const database = repository.database;
    const recovery = getRegisteredRecoveryLog(repository.userRoot);
    if (!recovery) {
        throw new MultihogStateError('Generation recovery storage is unavailable.', 'RECOVERY_UNAVAILABLE', 503);
    }
    recovery.reconcileCommittedLedger(database);
    const requestChecksum = checksum(request);
    database.exec('BEGIN IMMEDIATE');
    const sessions = [];
    let committed = false;
    try {
        const receipt = database.prepare(`SELECT * FROM multihog_generation_receipts
            WHERE mutation_id = ?`).get(mutationId);
        if (receipt) {
            if (receipt.request_checksum !== requestChecksum) throw new MultihogMutationReuseError();
            const response = JSON.parse(receipt.response_json);
            if (!recovery.hasCommit(receipt.commit_sequence, mutationId)) {
                recovery.commit(receipt.commit_sequence, mutationId, checksum(response));
            }
            database.exec('COMMIT');
            committed = true;
            return response;
        }
        for (const table of TABLES) sessions.push({ table, session: database.createSession({ table }) });
        const sequence = recovery.reserveSequence();
        const response = apply();
        const resultChecksum = checksum(response);
        const now = Date.now();
        database.prepare(`INSERT INTO multihog_generation_receipts(
            mutation_id, request_checksum, response_json, commit_sequence, committed_at
        ) VALUES (?, ?, ?, ?, ?)`).run(mutationId, requestChecksum, JSON.stringify(response), sequence, now);
        database.prepare('DELETE FROM multihog_generation_receipts WHERE committed_at < ?').run(now - RECEIPT_AGE_MS);
        database.prepare(`DELETE FROM multihog_generation_receipts WHERE mutation_id IN (
            SELECT mutation_id FROM multihog_generation_receipts ORDER BY commit_sequence DESC LIMIT -1 OFFSET ?
        )`).run(MAX_RECEIPTS);
        database.prepare(`DELETE FROM multihog_lifecycle_events WHERE sequence NOT IN (
            SELECT sequence FROM multihog_lifecycle_events ORDER BY sequence DESC LIMIT 2000
        )`).run();
        database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
            result_checksum, committed_at) VALUES (?, ?, 'multihog-generation', ?, ?, ?)`)
            .run(sequence, mutationId, requestChecksum, resultChecksum, now);
        const changesets = sessions.map(({ table, session }) => ({ table, data: session.changeset() }))
            .filter(item => item.data.length);
        repository.testHooks?.beforeRedo?.();
        recovery.prepare(sequence, mutationId, requestChecksum, changesets);
        repository.testHooks?.afterRedo?.();
        repository.testHooks?.beforeCommit?.();
        database.exec('COMMIT');
        committed = true;
        repository.testHooks?.afterCommit?.();
        recovery.commit(sequence, mutationId, resultChecksum);
        return response;
    } catch (error) {
        if (!committed) database.exec('ROLLBACK');
        throw error;
    } finally {
        for (const { session } of sessions) session.close();
    }
}

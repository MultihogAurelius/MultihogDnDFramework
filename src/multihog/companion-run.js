import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { recordLifecycleEvent } from './lifecycle-events.js';
import { publicProviderAccounting } from './provider-accounting.js';

export const COMPANION_CONTRACT = 'companion-v1';

/** A subscriber needs status and acknowledged results, never frozen prompts or provider policy. */
export function companionRunStatus(run) {
    if (!run || run.callerId !== 'companion-turn') return run;
    return { id: run.id, chatId: run.chatId, callerId: run.callerId, status: run.status,
        attempts: run.attempts, nextAttemptAt: run.nextAttemptAt, error: run.error,
        createdAt: run.createdAt, updatedAt: run.updatedAt, completedAt: run.completedAt,
        providerAccounting: publicProviderAccounting(run.providerAccounting),
        output: ['succeeded', 'cancelled'].includes(run.status) ? run.output : null };
}
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

export function assertNoCompanionRun(database, chatId, ownerId = null) {
    const row = database.prepare(`SELECT id FROM multihog_utility_runs WHERE chat_id = ? AND caller_id = 'companion-turn'
        AND status IN ('queued', 'running', 'waiting_retry', 'failed') AND (? IS NULL OR id <> ?) LIMIT 1`).get(chatId, ownerId, ownerId);
    if (row) throw new MultihogStateError('Finish, retry or cancel this campaign\'s Companion request before changing it.', 'COMPANION_IN_PROGRESS', 409, { runId: row.id });
}

export function owningCompanionRun(database, runId, leaseToken) {
    const row = database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?').get(runId);
    if (!row || row.caller_id !== 'companion-turn' || row.status !== 'running' || row.lease_token !== leaseToken
        || Number(row.lease_expires_at) <= Date.now()) throw new MultihogStateError('Companion lease is no longer valid.', 'UTILITY_LEASE_CONFLICT', 409);
    return { row, policy: JSON.parse(row.policy_json), progress: JSON.parse(row.output_json || 'null') };
}

function boundedHistory(history) {
    const result = history.slice(-100);
    while (result.length && Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) result.shift();
    return result;
}

/** Used only inside the owning recovery transaction. */
export function appendCompanionTranscript(database, { chatId, expectedRevision, message, mutationId, now = Date.now() }) {
    const row = database.prepare(`SELECT revision, payload FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'companion'`).get(chatId);
    const actual = Number(row?.revision || 0);
    if (actual !== expectedRevision) throw new MultihogStateError('The Companion transcript changed after this request was queued.', 'REVISION_CONFLICT', 409);
    const value = JSON.parse(row?.payload || '{}');
    const history = value.adventureCompanion?.history || [];
    if (!Array.isArray(history)) throw new MultihogStateError('The committed Companion history is malformed.', 'INVALID_COMPANION_TRANSCRIPT', 409);
    value.adventureCompanion = { ...value.adventureCompanion, history: boundedHistory([...history, message]) };
    const payload = JSON.stringify(value), revision = actual + 1;
    database.prepare(`INSERT INTO multihog_components(scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at)
        VALUES ('campaign', ?, 'companion', ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET
        revision = excluded.revision, payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`)
        .run(chatId, revision, payload, hash(payload), mutationId, now);
    recordLifecycleEvent(database, { type: 'campaign:changed', chatId, componentRevisions: { companion: revision }, mutationId,
        chatRevision: Number(database.prepare('SELECT revision FROM chats WHERE id = ?').get(chatId).revision), payload: { component: 'companion' }, now });
    return revision;
}

export function saveCompanionProgress(database, { runId, leaseToken, progress, delay = 0 }) {
    owningCompanionRun(database, runId, leaseToken);
    const encoded = JSON.stringify(progress);
    if (Buffer.byteLength(encoded) > 2 * 1024 * 1024) {
        throw new MultihogStateError('Companion action context exceeds its bounded size.', 'COMPANION_CONTEXT_TOO_LARGE', 413);
    }
    const now = Date.now();
    database.prepare(`UPDATE multihog_utility_runs SET status = 'queued', output_json = ?,
        attempt_count = 0, next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, error_json = NULL, updated_at = ? WHERE id = ?`)
        .run(encoded, delay ? now + delay : null, now, runId);
}

export function finishCompanionRun(database, { runId, leaseToken, content, progress = null, generationRunId = null, mutationId }) {
    const { row, policy } = owningCompanionRun(database, runId, leaseToken);
    if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 256 * 1024) {
        throw new MultihogStateError('Companion did not produce a bounded final reply.', 'INVALID_COMPANION_OUTPUT', 422);
    }
    const companionRevision = row.scope_type === 'campaign'
        ? appendCompanionTranscript(database, { chatId: row.chat_id, expectedRevision: policy.companionRevision,
            message: { role: 'assistant', content }, mutationId })
        : null;
    const output = { content, companionRevision, generationRunId, actions: progress?.results || [] };
    const now = Date.now();
    database.prepare(`UPDATE multihog_utility_runs SET status = 'succeeded', output_json = ?, messages_json = '[]', tools_json = '[]',
        policy_json = ?, next_attempt_at = NULL,
        lease_token = NULL, lease_expires_at = NULL, error_json = NULL, completed_at = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(output), JSON.stringify({ resultContract: COMPANION_CONTRACT, ...(companionRevision == null ? {} : { companionRevision }) }), now, now, runId);
    return output;
}


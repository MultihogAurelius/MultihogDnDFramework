import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { commitGenerationMutation } from './generation-transaction.js';
import { MultihogStateError } from './errors.js';
import { recordLoreEffect } from './variant-effects.js';
import { recordLifecycleEvent } from './lifecycle-events.js';
import { LORE_SCOPE_STATE_KEYS } from '../../public/scripts/multihog/schema-registry.js';

const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const MAX_PENDING_EFFECT_BYTES = 16 * 1024 * 1024;
const MAX_RUN_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

export function readNarratorToolResults(database, runId) {
    return database.prepare('SELECT * FROM multihog_narrator_tools WHERE run_id = ? ORDER BY ordinal').all(runId).map(row => {
        if (hash(row.call_json) !== row.call_checksum || hash(row.result_json) !== row.result_checksum) {
            throw new MultihogStateError('The durable tool transcript failed its checksum.', 'TOOL_TRANSCRIPT_CORRUPT', 503);
        }
        return { call: JSON.parse(row.call_json), result: JSON.parse(row.result_json) };
    });
}

/** One synchronous recovery transaction owns lore and the provider-visible tool answer. */
export function commitNarratorTool(repository, { job, call, lore, loreWrite, renderResult }) {
    if (typeof call?.id !== 'string' || !call.id || call.id.length > 512
        || typeof call.name !== 'string' || !call.name || typeof renderResult !== 'function') {
        throw new MultihogStateError('An identified first-party tool result is required.', 'INVALID_TOOL_RESULT', 400);
    }
    const callJson = JSON.stringify(call);
    const result = commitGenerationMutation(repository, {
        mutationId: `narrator-tool:${job.runId}:${call.id}`,
        request: { action: 'narrator.tool', runId: job.runId, call },
        apply: () => {
            const stored = repository.database.prepare('SELECT * FROM multihog_narrator_tools WHERE run_id = ? AND call_id = ?')
                .get(job.runId, call.id);
            if (stored) {
                if (stored.call_checksum !== hash(callJson)) throw new MultihogStateError('Tool identity was reused.', 'TOOL_ID_REUSED', 409);
                return { runId: job.runId, result: readNarratorToolResults(repository.database, job.runId)
                    .find(item => item.call.id === call.id).result };
            }
            const current = repository.database.prepare("SELECT * FROM multihog_generation_jobs WHERE id = ? AND run_id = ? AND kind = 'narrator'")
                .get(job.id, job.runId);
            if (!current || current.status !== 'running' || current.lease_token !== job.leaseToken
                || Number(current.lease_expires_at) <= Date.now()) {
                throw new MultihogStateError('Narrator lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
            }
            const run = repository.getGenerationRun(job.runId);
            const scopeId = String(run.promptSnapshot.components?.['campaign-config']?.value?.lorebookScopeId || run.chatId);
            const transcript = repository.database.prepare(`SELECT count(*) AS count,
                coalesce(sum(length(CAST(call_json AS BLOB)) + length(CAST(result_json AS BLOB))), 0) AS bytes
                FROM multihog_narrator_tools WHERE run_id = ?`).get(run.id);
            if (transcript.count >= 64) throw new MultihogStateError('Narrator tool count limit reached.', 'TOOL_LIMIT', 413);
            let effects = null;
            const prepareAnswer = view => {
                let committed = null;
                if (loreWrite) {
                    if (!Array.isArray(loreWrite.operations)) {
                        throw new MultihogStateError('Tool lore operations must be an array.', 'INVALID_TOOL_RESULT', 400);
                    }
                    const scopedIds = new Set(view.catalog({ scopeId }).map(row => row.id.toLowerCase()));
                    const ids = loreWrite.operations.flatMap(operation => [operation.id, operation.survivorId, ...(operation.targetIds || [])]).filter(Boolean);
                    if (ids.some(id => !scopedIds.has(String(id).toLowerCase()))) {
                        throw new MultihogStateError('A tool cannot mutate lore outside its queued scope.', 'JOB_LORE_SCOPE_CONFLICT', 409);
                    }
                    for (const operation of loreWrite.operations) {
                        if (operation.op !== 'create') continue;
                        const book = repository.database.prepare(`SELECT b.id, s.scope_id FROM lorebooks b LEFT JOIN scope_books s
                            ON s.lorebook_id = b.id AND s.scope_id = ? WHERE b.name = ? COLLATE NOCASE`).get(scopeId, operation.book);
                        if (book && !book.scope_id) {
                            throw new MultihogStateError('The requested book belongs outside this lore scope.', 'JOB_LORE_SCOPE_CONFLICT', 409);
                        }
                    }
                    const scopeBefore = view.getScopeState(scopeId).value;
                    const entriesBefore = view.captureEntryEffects(ids);
                    committed = view.commitEntries({ ...loreWrite, scopeId,
                        mutationId: `tool-lore:${run.id}:${call.id}`, chatId: run.chatId, variantId: null });
                    const affected = committed.affectedIds;
                    for (const id of affected) if (!Object.hasOwn(entriesBefore, id)) entriesBefore[id] = null;
                    const scopeAfter = view.getScopeState(scopeId).value;
                    const changedBefore = {}, changedAfter = {};
                    for (const key of LORE_SCOPE_STATE_KEYS) {
                        if (Object.hasOwn(scopeBefore, key) === Object.hasOwn(scopeAfter, key)
                            && JSON.stringify(scopeBefore[key]) === JSON.stringify(scopeAfter[key])) continue;
                        if (Object.hasOwn(scopeBefore, key)) changedBefore[key] = scopeBefore[key];
                        if (Object.hasOwn(scopeAfter, key)) changedAfter[key] = scopeAfter[key];
                    }
                    effects = { scopeId, scopeBefore: changedBefore, scopeAfter: changedAfter,
                        entriesBefore, entriesAfter: view.captureEntryEffects(affected) };
                }
                return renderResult(committed);
            };
            const answer = loreWrite ? lore.withTransaction(repository.database, prepareAnswer) : renderResult(null);
            const resultJson = JSON.stringify(answer);
            if (typeof resultJson !== 'string') {
                throw new MultihogStateError('A serializable tool answer is required.', 'INVALID_TOOL_RESULT', 400);
            }
            if (Number(transcript.bytes) + Buffer.byteLength(callJson + resultJson) > MAX_RUN_TRANSCRIPT_BYTES) {
                throw new MultihogStateError('Narrator tool transcript limit reached.', 'TOOL_TRANSCRIPT_LIMIT', 413);
            }
            const effectJson = effects ? JSON.stringify(effects) : '';
            const pending = Number(repository.database.prepare('SELECT coalesce(sum(effects_bytes), 0) AS bytes FROM multihog_narrator_tools').get().bytes);
            if (pending + Buffer.byteLength(effectJson) > MAX_PENDING_EFFECT_BYTES) {
                throw new MultihogStateError('Pending tool effects exceed their bounded storage.', 'TOOL_EFFECT_LIMIT', 413);
            }
            const now = Date.now();
            repository.database.prepare(`INSERT INTO multihog_narrator_tools(run_id, call_id, ordinal, call_json,
                call_checksum, result_json, result_checksum, effects, effects_checksum, effects_bytes, committed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(run.id, call.id, Number(transcript.count), callJson,
                hash(callJson), resultJson, hash(resultJson), effects ? zlib.gzipSync(effectJson) : null,
                effects ? hash(effectJson) : null, Buffer.byteLength(effectJson), now);
            recordLifecycleEvent(repository.database, { type: 'generation:tool-committed', chatId: run.chatId,
                messageId: run.assistantMessageId, generationId: run.id,
                mutationId: `narrator-tool:${run.id}:${call.id}`, payload: { name: call.name, callId: call.id }, now });
            return { runId: run.id, result: answer };
        },
    });
    if (loreWrite) lore.reconcileProjections();
    return result.result;
}

/** Pending lore effects acquire the actual new immutable variant in assistant promotion. */
export function promoteNarratorToolEffects(database, { runId, chatId, variantId, now }) {
    const rows = database.prepare('SELECT * FROM multihog_narrator_tools WHERE run_id = ? AND effects IS NOT NULL ORDER BY ordinal').all(runId);
    for (const row of rows) {
        let serialized;
        try { serialized = zlib.gunzipSync(row.effects, { maxOutputLength: MAX_PENDING_EFFECT_BYTES }).toString('utf8'); }
        catch { throw new MultihogStateError('Pending tool effects cannot be decoded.', 'TOOL_EFFECT_CORRUPT', 503); }
        if (hash(serialized) !== row.effects_checksum) throw new MultihogStateError('Pending tool effects failed their checksum.', 'TOOL_EFFECT_CORRUPT', 503);
        recordLoreEffect(database, { ...JSON.parse(serialized), variantId, chatId, now });
    }
    database.prepare('UPDATE multihog_narrator_tools SET effects = NULL, effects_checksum = NULL, effects_bytes = 0 WHERE run_id = ?').run(runId);
}

/** A stopped reply has no variant. Its acknowledged tools remain committed lore
 * (and ordinary bounded lore undo), not effects waiting for a nonexistent reply. */
export function releaseAbortedNarratorToolEffects(database, runId) {
    database.prepare('UPDATE multihog_narrator_tools SET effects = NULL, effects_checksum = NULL, effects_bytes = 0 WHERE run_id = ?').run(runId);
}

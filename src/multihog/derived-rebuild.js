import crypto from 'node:crypto';
import { ChatStateError } from '../chat-state/errors.js';
import { MultihogStateError } from './errors.js';
import { applyVariantDerivedState, resetVariantEffectForRebuild } from './variant-effects.js';
import { queuePostTurnPipeline } from './post-turn-pipeline.js';
import { pruneHistoryWithinTransaction, HISTORY_RETENTION_BYTES } from '../user-state/history-retention.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';

const checksum = text => crypto.createHash('sha256').update(text).digest('hex');

function readRebuildConfiguration(database, chatId) {
    const rows = database.prepare(`SELECT component_name, revision, payload FROM multihog_components
        WHERE (scope_type = 'global' AND scope_id = 'current' AND component_name = ?)
           OR (scope_type = 'campaign' AND scope_id = ? AND component_name = ?)`)
        .all(MULTIHOG_COMPONENTS.GLOBAL_CONFIG, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
    return Object.fromEntries(rows.map(row => [row.component_name, {
        revision: Number(row.revision), value: JSON.parse(row.payload),
    }]));
}

export function rebuildProfile(database, chatId) {
    const stored = database.prepare('SELECT profile_json, checksum FROM multihog_rebuild_profiles WHERE chat_id = ?').get(chatId);
    if (stored) {
        if (checksum(stored.profile_json) !== stored.checksum) throw new ChatStateError('The rebuild profile failed its checksum.', 'REBUILD_PROFILE_CORRUPT', 503);
        return JSON.parse(stored.profile_json);
    }
    // Existing SQLite runs remain valid sources; no JSON or browser profile fallback.
    const run = database.prepare(`SELECT profile_snapshot_json FROM multihog_generation_runs WHERE chat_id = ?
        AND json_extract(profile_snapshot_json, '$.provider') IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`).get(chatId);
    if (run) return JSON.parse(run.profile_snapshot_json);
    throw new ChatStateError('Generate a turn with a saved connection before rebuilding this campaign.', 'REBUILD_PROFILE_REQUIRED', 409);
}

/** Reverse deleted turns from newest to oldest in the chat commit's transaction. */
export function rewindDerivedTimeline(database, { chatId, ordinal, now }) {
    const selected = database.prepare(`SELECT s.variant_id, m.message_id FROM chat_messages m
        JOIN multihog_variant_selection s ON s.message_id = m.message_id
        WHERE m.chat_id = ? AND m.ordinal >= ? AND coalesce(json_extract(m.payload_json, '$.is_user'), 0) = 0
        AND coalesce(json_extract(m.payload_json, '$.is_system'), 0) = 0
        AND coalesce(json_extract(m.payload_json, '$.extra.is_tool_intermediary'), 0) = 0 ORDER BY m.ordinal DESC`).all(chatId, ordinal);
    const result = { componentRevisions: {}, loreChanged: false };
    for (const row of selected) {
        let reverted;
        try {
            reverted = applyVariantDerivedState(database, {
                chatId, outgoingVariantId: row.variant_id, incomingVariantId: null, allowAlreadyReverted: true, now,
            });
        } catch (error) {
            if (error.code !== 'VARIANT_EFFECT_CONFLICT') throw error;
            const { entryId, component, path, pinned } = error.details || {};
            const field = entryId ? `lore entry ${entryId}` : [component, path].filter(Boolean).join('.');
            let message = field
                ? `Cannot rewind ${field} because it differs from the recorded turn state.`
                : 'Cannot rewind the campaign because it differs from the recorded turn state.';
            if (pinned) message = `Cannot delete lore entry ${entryId} while it is pinned.`;
            throw new ChatStateError(message, 'CHAT_REWIND_CONFLICT', 409, { ...error.details, messageId: row.message_id });
        }
        Object.assign(result.componentRevisions, reverted.componentRevisions);
        result.loreChanged ||= reverted.loreChanged;
    }
    database.prepare(`UPDATE multihog_variant_effect_sets SET invalidated_at = ?, updated_at = ? WHERE variant_id IN (
        SELECT v.id FROM multihog_message_variants v JOIN chat_messages m ON m.message_id = v.message_id
        WHERE m.chat_id = ? AND m.ordinal >= ?)` ).run(now, now, chatId, ordinal);
    database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(chatId);
    database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(chatId);
    pruneHistoryWithinTransaction(database, HISTORY_RETENTION_BYTES);
    return result;
}

/** Queue chronological, dependency-linked re-derivation without regenerating any message text. */
export function queueDerivedRebuild(database, { chatId, ordinal, revision, profile, mutationId, now }) {
    const messages = database.prepare(`SELECT m.message_id, m.ordinal, s.variant_id FROM chat_messages m
        JOIN multihog_variant_selection s ON s.message_id = m.message_id WHERE m.chat_id = ? AND m.ordinal >= ?
        AND coalesce(json_extract(m.payload_json, '$.is_user'), 0) = 0 AND coalesce(json_extract(m.payload_json, '$.is_system'), 0) = 0
        AND coalesce(json_extract(m.payload_json, '$.extra.is_tool_intermediary'), 0) = 0
        ORDER BY m.ordinal`).all(chatId, ordinal);
    if (!messages.length) return { required: false, turns: [] };
    const runId = crypto.randomUUID();
    const first = messages[0];
    const firstUser = database.prepare(`SELECT message_id FROM chat_messages WHERE chat_id = ? AND ordinal < ?
        AND json_extract(payload_json, '$.is_user') = 1 ORDER BY ordinal DESC LIMIT 1`).get(chatId, first.ordinal);
    const prompt = { mode: 'rebuild', components: readRebuildConfiguration(database, chatId) };
    database.prepare(`INSERT INTO multihog_generation_runs(id, chat_id, user_message_id, assistant_message_id,
        selected_variant_id, status, profile_snapshot_json, prompt_snapshot_json, input_revisions_json,
        mutation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'streaming', ?, ?, ?, ?, ?, ?)`)
        .run(runId, chatId, firstUser?.message_id || null, first.message_id, first.variant_id, JSON.stringify(profile),
            JSON.stringify(prompt), JSON.stringify({ chat: revision }), `${mutationId}:rebuild`, now, now);
    const turns = [];
    let predecessor = null;
    for (const message of messages) {
        const contextId = crypto.randomUUID();
        const user = database.prepare(`SELECT message_id FROM chat_messages WHERE chat_id = ? AND ordinal < ?
            AND json_extract(payload_json, '$.is_user') = 1 ORDER BY ordinal DESC LIMIT 1`).get(chatId, message.ordinal);
        const payload = { contextJobId: contextId, rebuild: { throughMessageId: message.message_id,
            ordinal: Number(message.ordinal), variantId: message.variant_id, userMessageId: user?.message_id || null } };
        resetVariantEffectForRebuild(database, { chatId, variantId: message.variant_id, now });
        database.prepare(`INSERT INTO multihog_generation_jobs(id, run_id, chat_id, kind, required, status,
            dependencies_json, input_revisions_json, payload_json, attempt_count, created_at, updated_at)
            VALUES (?, ?, ?, 'derived-rebuild-context', 1, 'queued', ?, '{}', ?, 0, ?, ?)`)
            .run(contextId, runId, chatId, JSON.stringify(predecessor ? [predecessor] : []), JSON.stringify(payload), now, now);
        const jobs = queuePostTurnPipeline(database, { runId, chatId, inputRevisions: { chat: revision }, predecessorJobId: contextId, now, payload });
        predecessor = jobs['world-progression-recheck'];
        turns.push({ messageId: message.message_id, variantId: message.variant_id });
    }
    return { required: true, runId, turns };
}

/** One durable barrier owns the whole rebuild; each job has immutable per-turn targets. */
export function getJobGenerationRun(repository, job) {
    const run = repository.getGenerationRun(job.runId);
    if (run.mode !== 'rebuild') return run;
    const target = job.payload?.rebuild;
    const context = run.jobs.find(item => item.id === job.payload?.contextJobId)?.output?.snapshot;
    if (!target || !context) throw new MultihogStateError('The rebuild step lacks committed context.', 'REBUILD_CONTEXT_REQUIRED', 409);
    return { ...run, assistantMessageId: target.throughMessageId, userMessageId: target.userMessageId,
        selectedVariantId: target.variantId, inputRevisions: context.inputRevisions,
        promptSnapshot: { ...run.promptSnapshot, ...context,
            components: run.promptSnapshot.components || context.components, rebuild: target } };
}

/** Each replay step sees only its historical prefix, never later narration. */
export function chatReaderForRebuild(chats, run) {
    if (run?.mode !== 'rebuild') return chats;
    const through = run.promptSnapshot?.rebuild?.throughMessageId;
    return { getChat(chatId) {
        if (chatId !== run.chatId) throw new MultihogStateError('Rebuild attempted to read another campaign.', 'REBUILD_TARGET_CONFLICT', 409);
        const chat = chats.getChat(chatId);
        const end = chat.messages.findIndex(message => message.message_id === through);
        if (end < 0) throw new MultihogStateError('The rebuild message no longer exists.', 'REBUILD_TARGET_CONFLICT', 409);
        return { ...chat, messages: chat.messages.slice(0, end + 1) };
    } };
}

import crypto from 'node:crypto';
import { ChatStateError } from './errors.js';
import { applyVariantDerivedState, inheritVariantEffect, resetVariantEffectForRebuild } from '../multihog/variant-effects.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(value) {
    return JSON.stringify(value ?? null);
}

function parse(value, fallback = null) {
    try { return JSON.parse(value); } catch { return fallback; }
}

function checksum(value) {
    return crypto.createHash('sha256').update(typeof value === 'string' ? value : json(value)).digest('hex');
}

export function messageSearchText(payload) {
    return [payload?.name, payload?.mes, payload?.extra?.reasoning]
        .filter(value => typeof value === 'string').join('\n');
}

export function insertMessage(database, chatId, messageId, ordinal, payload, now = Date.now()) {
    const clean = { ...payload };
    delete clean.message_id;
    const serialized = json(clean);
    database.prepare(`INSERT INTO chat_messages(message_id, chat_id, ordinal, payload_json, payload_checksum,
        search_text, speaker, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(messageId, chatId, ordinal, serialized, checksum(serialized), messageSearchText(clean),
            String(clean.name || ''), now, now);
    insertVariant(database, chatId, messageId, serialized, now);
}

function insertVariant(database, chatId, messageId, serializedPayload, now = Date.now(), { sourceRunId = null, inheritEffects = true } = {}) {
    const payloadChecksum = checksum(serializedPayload);
    const existing = database.prepare(`SELECT v.id FROM multihog_message_variants v
        LEFT JOIN multihog_variant_tombstones t ON t.variant_id = v.id
        WHERE v.message_id = ? AND v.checksum = ? AND t.variant_id IS NULL`).get(messageId, payloadChecksum);
    if (!existing && database.prepare(`SELECT 1 FROM multihog_message_variants
        WHERE message_id = ? AND checksum = ?`).get(messageId, payloadChecksum)) {
        throw new ChatStateError('An identical deleted swipe cannot be reused. Change the reply before saving it.',
            'VARIANT_PAYLOAD_REUSED', 409);
    }
    if (existing && database.prepare(`SELECT 1 FROM multihog_variant_slots
        WHERE variant_id = ? AND swipe_id <> ?`).get(existing.id, Number(parse(serializedPayload, {})?.swipe_id ?? 0))) {
        throw new ChatStateError('This reply belongs to a different swipe slot. Reload before saving.',
            'VARIANT_SLOT_CONFLICT', 409);
    }
    const variantId = existing?.id || crypto.randomUUID();
    const previousVariantId = database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
        .get(messageId)?.variant_id || null;
    if (!existing) {
        database.prepare(`INSERT INTO multihog_message_variants(
            id, chat_id, message_id, source_run_id, payload_json, checksum, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(variantId, chatId, messageId, sourceRunId,
            serializedPayload, payloadChecksum, now);
    }
    const swipeId = Number(parse(serializedPayload, {})?.swipe_id ?? 0);
    if (Number.isSafeInteger(swipeId) && swipeId >= 0) {
        database.prepare(`INSERT INTO multihog_variant_slots(message_id, swipe_id, variant_id)
            VALUES (?, ?, ?) ON CONFLICT(message_id, swipe_id) DO UPDATE SET variant_id = excluded.variant_id`)
            .run(messageId, swipeId, variantId);
    }
    database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
        VALUES (?, ?, 1, ?) ON CONFLICT(message_id) DO UPDATE SET variant_id = excluded.variant_id,
            revision = multihog_variant_selection.revision + 1, selected_at = excluded.selected_at`)
        .run(messageId, variantId, now);
    if (!inheritEffects) {
        database.prepare('UPDATE multihog_variant_effect_sets SET selected = 0, updated_at = ? WHERE variant_id = ?')
            .run(now, previousVariantId);
        resetVariantEffectForRebuild(database, { variantId, chatId, now });
    } else if (previousVariantId && previousVariantId !== variantId) {
        inheritVariantEffect(database, { fromVariantId: previousVariantId, toVariantId: variantId, chatId, now });
    }
    return variantId;
}

export function replaceMessage(database, chatId, messageId, payload, now, options) {
    const clean = { ...payload };
    delete clean.message_id;
    const serialized = json(clean);
    const result = database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?,
        search_text = ?, speaker = ?, revision = revision + 1, updated_at = ?
        WHERE chat_id = ? AND message_id = ?`)
        .run(serialized, checksum(serialized), messageSearchText(clean), String(clean.name || ''), now, chatId, messageId);
    if (!result.changes) throw new ChatStateError(`Message not found: ${messageId}`, 'MESSAGE_NOT_FOUND', 404);
    insertVariant(database, chatId, messageId, serialized, now, options);
}

export function commitNarratorMessage(database, { runId, chat, messageId, mode, payload, interrupts, now }) {
    const existingAssistant = database.prepare('SELECT message_id, ordinal, payload_json FROM chat_messages WHERE message_id = ? AND chat_id = ?')
        .get(messageId, chat.id);
    if (['swipe', 'continue'].includes(mode) && !existingAssistant) {
        throw new ChatStateError('The original assistant message is missing.', 'INVALID_SWIPE_TARGET', 409);
    }
    const isNewSwipe = mode === 'swipe';
    let derived;
    if (isNewSwipe) {
        const outgoingVariantId = database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId)?.variant_id || null;
        derived = applyVariantDerivedState(database, {
            chatId: chat.id, outgoingVariantId, incomingVariantId: null, allowAlreadyReverted: true, now,
        });
    }
    if (existingAssistant) {
        if (interrupts.length) {
            const existingOrdinal = Number(existingAssistant.ordinal);
            const trailing = database.prepare('SELECT message_id, ordinal FROM chat_messages WHERE chat_id = ? AND ordinal >= ? ORDER BY ordinal DESC')
                .all(chat.id, existingOrdinal);
            const bump = database.prepare('UPDATE chat_messages SET ordinal = ? WHERE chat_id = ? AND message_id = ?');
            for (const row of trailing) bump.run(Number(row.ordinal) + interrupts.length, chat.id, row.message_id);
            for (const [offset, msg] of interrupts.entries()) {
                const msgId = UUID_PATTERN.test(msg?.message_id) ? msg.message_id : crypto.randomUUID();
                insertMessage(database, chat.id, msgId, existingOrdinal + offset, msg, now);
            }
        }
        let committedPayload = payload;
        if (['swipe', 'continue'].includes(mode)) {
            const previous = parse(existingAssistant.payload_json, {});
            const swipes = Array.isArray(previous.swipes) && previous.swipes.length
                ? previous.swipes.slice() : [String(previous.mes || '')];
            const swipeInfo = Array.isArray(previous.swipe_info) ? previous.swipe_info.slice() : [];
            while (swipeInfo.length < swipes.length) swipeInfo.push({ extra: {} });
            committedPayload = { ...previous, ...payload, swipe_id: swipes.length,
                swipes: [...swipes, String(payload.mes || '')],
                swipe_info: [...swipeInfo, {
                    send_date: payload.send_date ?? now,
                    gen_started: payload.gen_started,
                    gen_finished: payload.gen_finished,
                    extra: payload.extra || {},
                }] };
        }
        replaceMessage(database, chat.id, messageId, committedPayload, now, { inheritEffects: !isNewSwipe });
    }
    else {
        let ordinal = Number(database.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS ordinal
            FROM chat_messages WHERE chat_id = ?`).get(chat.id).ordinal);
        for (const msg of interrupts) {
            const msgId = UUID_PATTERN.test(msg?.message_id) ? msg.message_id : crypto.randomUUID();
            insertMessage(database, chat.id, msgId, ordinal++, msg, now);
        }
        insertMessage(database, chat.id, messageId, ordinal, payload, now);
    }
    const selected = database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
        .get(messageId);
    database.prepare('UPDATE multihog_message_variants SET source_run_id = ? WHERE id = ?')
        .run(runId, selected.variant_id);
    return { variantId: selected.variant_id, derived };
}

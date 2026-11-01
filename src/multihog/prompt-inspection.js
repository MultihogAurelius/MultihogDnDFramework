import crypto from 'node:crypto';
import { composeNarratorMessages, redactSecrets } from './provider-dispatch.js';
import { publicPromptAccounting } from './prompt-accounting.js';
import { readNarratorToolResults } from './narrator-tool-store.js';
import { MultihogStateError } from './errors.js';
import { readProviderAccounting } from './provider-accounting-store.js';

const parse = value => JSON.parse(value || '{}');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Inspect a selected immutable variant. Never accept a run ID or prompt body from the browser. */
export function readPromptInspection(repository, chats, input, { readSecret, directories } = {}) {
    const { chatId, expectedRevision, loadToken, messageId, variantId } = input || {};
    if (!input || Object.keys(input).some(key => !['chatId', 'expectedRevision', 'loadToken', 'messageId', 'variantId'].includes(key))
        || typeof messageId !== 'string' || !messageId || (variantId !== undefined && typeof variantId !== 'string')) {
        throw new MultihogStateError('A loaded chat and immutable message identity are required.', 'INVALID_PROMPT_INSPECTION', 400);
    }
    chats.validateLoadedChat({ chatId, expectedRevision, loadToken });
    const row = repository.database.prepare(`SELECT m.message_id, s.variant_id, v.source_run_id, r.chat_id AS source_chat_id,
        r.prompt_snapshot_json, r.profile_snapshot_json, r.created_at
        FROM chat_messages m LEFT JOIN multihog_variant_selection s ON s.message_id=m.message_id
        LEFT JOIN multihog_message_variants v ON v.id=s.variant_id AND v.message_id=m.message_id AND v.chat_id=m.chat_id
        LEFT JOIN multihog_generation_runs r ON r.id=v.source_run_id
        WHERE m.chat_id=? AND m.message_id=?`).get(chatId, messageId);
    if (!row) throw new MultihogStateError('Message not found in the loaded chat.', 'MESSAGE_NOT_FOUND', 404);
    if (variantId !== undefined && variantId !== row.variant_id) {
        throw new MultihogStateError('The selected message variant changed. Reopen its prompt.', 'REVISION_CONFLICT', 409);
    }
    const identity = { chatId, chatRevision: expectedRevision, messageId, variantId: row.variant_id || null };
    const snapshot = parse(row.prompt_snapshot_json);
    if (!row.source_run_id || !snapshot.checksum || !Array.isArray(snapshot.contributions)) {
        return { ...identity, available: false, reason: 'NOT_RETAINED',
            message: 'No retained Narrator prompt is available for this variant. Imported messages and expired run records have no prompt to inspect.' };
    }
    const { checksum, ...source } = snapshot;
    if (hash(source) !== checksum) throw new MultihogStateError('The retained prompt failed its checksum.', 'PROMPT_SNAPSHOT_CORRUPT', 503);
    const profile = parse(row.profile_snapshot_json);
    // Resolve only for redaction. No secret reference, endpoint, headers or profile configuration is returned.
    const secrets = {};
    for (const [name, reference] of Object.entries(profile.secretRefs || {})) {
        if (typeof readSecret !== 'function') throw new MultihogStateError('Prompt inspection requires server secret redaction.', 'SECRET_READER_REQUIRED', 503);
        const key = typeof reference === 'string' ? reference : reference?.key;
        const value = key ? readSecret(directories, key, typeof reference === 'object' ? reference.id : null) : '';
        if (value) secrets[name] = String(value);
    }
    return redactSecrets({ ...identity, available: true, runId: row.source_run_id, sourceChatId: row.source_chat_id,
        inherited: row.source_chat_id !== chatId, createdAt: Number(row.created_at),
        provider: String(profile.provider || ''), model: String(profile.config?.model || ''),
        accounting: publicPromptAccounting(snapshot.accounting),
        providerAccounting: readProviderAccounting(repository.database, 'generation', row.source_run_id),
        messages: composeNarratorMessages(snapshot),
        contributions: snapshot.contributions.map(({ kind, content }) => ({ kind, content })),
        toolTranscript: readNarratorToolResults(repository.database, row.source_run_id),
        scope: 'Initial composed Narrator prompt and committed tool transcript. Request metrics cover retained provider rounds; reference text counts are estimates. Reported usage includes provider framing/media when available. Request bodies for later rounds are not retained.',
    }, secrets);
}

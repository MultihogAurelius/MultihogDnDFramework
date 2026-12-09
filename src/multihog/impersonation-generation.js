import { validForegroundInstruction } from '../../public/scripts/multihog/foreground-instruction.js';
import { MultihogStateError } from './errors.js';
import { loadPromptSources } from './prompt-sources.js';

export function validateImpersonationIntent(intent) {
    if (!intent || intent.kind !== 'chat-impersonation' || Object.keys(intent).some(key => !['kind', 'prefix', 'instruction'].includes(key))
        || (intent.instruction !== undefined && !validForegroundInstruction(intent.instruction))
        || typeof intent.prefix !== 'string' || Buffer.byteLength(intent.prefix) > 32 * 1024) {
        throw new MultihogStateError('Impersonation requires a bounded composer prefix.', 'INVALID_IMPERSONATION_INTENT', 400);
    }
}

/** Freeze the committed player identity and story inside the utility queue transaction. */
export function buildImpersonationPayload(intent, _values, _main, { database, userRoot, chatId, components, inputRevisions }) {
    validateImpersonationIntent(intent);
    const chat = database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_external_key
        FROM chats c JOIN chat_owners o ON o.id = c.owner_id WHERE c.id = ? AND c.deleted_at IS NULL`).get(chatId);
    if (!chat) throw new MultihogStateError('Chat not found.', 'CHAT_NOT_FOUND', 404);
    const sources = loadPromptSources({ database, userRoot, chat, components });
    const rows = database.prepare(`SELECT message_id, revision, payload_json FROM chat_messages
        WHERE chat_id = ? ORDER BY ordinal DESC LIMIT 20`).all(chatId).reverse();
    inputRevisions.impersonationMessages = rows.map(row => ({ id: row.message_id, revision: Number(row.revision) }));
    const history = rows.map(row => JSON.parse(row.payload_json)).filter(payload => !payload.is_system)
        .map(payload => ({ role: payload.is_user ? 'user' : 'assistant', content: String(payload.mes || '') }))
        .filter(message => message.content.trim());
    const native = database.prepare(`SELECT payload FROM documents WHERE document_type = 'native-settings' AND document_key = 'current'`).get();
    const playerName = (sources.player ? sources.player.name : sources.persona?.name) || 'Player';
    const bio = sources.player ? sources.player.bio : sources.persona?.description;
    const custom = String(JSON.parse(native?.payload || '{}').oai_settings?.impersonation_prompt || '')
        .replaceAll('{{user}}', () => playerName).replaceAll('{{char}}', () => sources.character?.name || 'Narrator');
    return {
        messages: [{ role: 'system', content: [
            'Draft the player’s next chat message. Write only the proposed message, in the player’s voice. Do not answer as the Narrator, control other characters, or add status footers. The result is an editable suggestion, not a committed action.',
            `Player: ${playerName}\n${bio || ''}`,
            custom,
        ].filter(Boolean).join('\n\n') }, ...history, { role: 'user', content: intent.prefix
            ? `Complete this player-message prefix. Return the complete proposed message including the prefix:\n${intent.prefix}`
            : 'Suggest the next player message for the committed conversation.' },
            ...(intent.instruction ? [{ role: 'user', content: intent.instruction }] : [])],
        tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true },
    };
}

import { get_encoding } from 'tiktoken';
import { composeNarratorMessages } from '../../public/scripts/multihog/prompt-snapshot.js';

let tokenizer;
const ENCODING = 'cl100k_base';

function measure(value) {
    const content = String(value || '');
    tokenizer ||= get_encoding(ENCODING);
    return {
        utf16Units: content.length,
        utf8Bytes: Buffer.byteLength(content),
        // Treat special-token spellings as ordinary prompt text.
        textTokens: tokenizer.encode(content, [], []).length,
    };
}

/** Reference text counts for explicit server-side prompt budgets, never provider billing estimates. */
export function measurePromptText(value) { return measure(value); }

/**
 * Frozen text accounting, not a provider billing/context-budget guarantee.
 * Tools, multimodal payloads, provider transforms and role framing are excluded.
 * Count composed messages separately: joining contributions changes token boundaries.
 */
export function measurePromptSnapshot(snapshot) {
    const contributions = (snapshot.contributions || []).map((item, index) => ({
        index, kind: item.kind, ...measure(item.content),
    }));
    const messages = composeNarratorMessages(snapshot).map((item, index) => ({
        index, role: item.role, ...measure(item.content),
    }));
    return {
        version: 1,
        tokenizer: ENCODING,
        accuracy: 'reference-text-only',
        contributions,
        messages,
        contributionTextTokens: contributions.reduce((sum, row) => sum + row.textTokens, 0),
        messageTextTokens: messages.reduce((sum, row) => sum + row.textTokens, 0),
        messageUtf8Bytes: messages.reduce((sum, row) => sum + row.utf8Bytes, 0),
    };
}

/** Public metrics contain only counts and known role/kind labels, never prompt text. */
export function publicPromptAccounting(value) {
    if (value?.version !== 1 || value.tokenizer !== ENCODING || value.accuracy !== 'reference-text-only') return null;
    const count = number => Number.isSafeInteger(number) && number >= 0 ? number : 0;
    const metrics = row => ({ index: count(row.index), utf16Units: count(row.utf16Units),
        utf8Bytes: count(row.utf8Bytes), textTokens: count(row.textTokens) });
    const kinds = new Set(['managed-main', 'character', 'persona', 'jailbreak', 'player-character', 'npc-relations',
        'narrative-pacing', 'cyoa', 'rng', 'memo', 'quests', 'footer-reminder', 'maps', 'lore', 'world-progression']);
    return {
        version: 1, tokenizer: ENCODING, accuracy: 'reference-text-only',
        contributions: (Array.isArray(value.contributions) ? value.contributions : []).slice(0, 32)
            .filter(row => row && kinds.has(row.kind)).map(row => ({ ...metrics(row), kind: row.kind })),
        contributionTextTokens: count(value.contributionTextTokens),
        messageTextTokens: count(value.messageTextTokens),
        messageUtf8Bytes: count(value.messageUtf8Bytes),
    };
}

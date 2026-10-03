import { expect, test } from '@jest/globals';
import { get_encoding } from 'tiktoken';
import { measurePromptSnapshot, publicPromptAccounting } from '../src/multihog/prompt-accounting.js';
import { composeNarratorMessages } from '../public/scripts/multihog/prompt-snapshot.js';

test('accounts for frozen contributions and composed messages without another RNG pass', () => {
    const snapshot = {
        contributions: [
            { kind: 'managed-main', content: 'Referee for Cormac. <|endoftext|>' },
            { kind: 'memo', content: 'Turn 2 — 🌊' },
            { kind: 'lore', content: 'NPC:2 | Sera' },
            { kind: 'rng', content: '[RNG_QUEUE v7.0]\n1. d20=8' },
        ],
        chat: { messages: [{ payload: { is_user: true, mes: 'Approach the ferry.' } }] },
    };
    const before = structuredClone(snapshot);
    const result = measurePromptSnapshot(snapshot);
    expect(result).toEqual(measurePromptSnapshot(snapshot));
    expect(snapshot).toEqual(before);
    expect(result.contributions.map(row => row.kind)).toEqual(['managed-main', 'memo', 'lore', 'rng']);
    expect(result.accuracy).toBe('reference-text-only');
    const encoding = get_encoding('cl100k_base');
    try {
        const messages = composeNarratorMessages(snapshot);
        expect(result.messageTextTokens).toBe(messages.reduce((sum, item) => sum + encoding.encode(item.content, [], []).length, 0));
        expect(result.messageUtf8Bytes).toBe(messages.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0));
    } finally { encoding.free(); }
    expect(JSON.stringify(result)).not.toContain('Cormac');
    expect(JSON.stringify(result)).not.toContain('Approach the ferry');
});

test('public accounting drops prompt text, secret-bearing metadata and unrecognized labels', () => {
    const publicValue = publicPromptAccounting({
        version: 1, tokenizer: 'cl100k_base', accuracy: 'reference-text-only',
        contributions: [
            { index: 0, kind: 'managed-main', utf16Units: 9, utf8Bytes: 9, textTokens: 3, content: 'sk-secret' },
            { index: 1, kind: 'sk-secret', utf16Units: 1, utf8Bytes: 1, textTokens: 1 },
        ],
        messages: [{ role: 'sk-secret', content: 'sk-secret' }],
        apiKey: 'sk-secret', contributionTextTokens: 4, messageTextTokens: 5, messageUtf8Bytes: 10,
    });
    expect(publicValue.contributions).toHaveLength(1);
    expect(publicValue.messageTextTokens).toBe(5);
    expect(JSON.stringify(publicValue)).not.toContain('sk-secret');
    expect(publicPromptAccounting({ version: 2 })).toBeNull();
});

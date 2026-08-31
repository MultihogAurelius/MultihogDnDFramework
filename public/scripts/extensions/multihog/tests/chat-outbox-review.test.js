import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { isEphemeralChatOutboxRecord } from '../../../chat-state-client.js';

describe('chat outbox review', () => {
    it('does not retain current-chat selection as recoverable chat content', () => {
        expect(isEphemeralChatOutboxRecord({ url: '/api/chats/select' })).toBe(true);
        expect(isEphemeralChatOutboxRecord({ url: '/api/chats/save' })).toBe(false);

        const source = readFileSync(new URL('../../../chat-state-client.js', import.meta.url), 'utf8');
        const select = source.slice(source.indexOf('export async function selectSqliteChat'),
            source.indexOf('export async function renameSqliteChat'));
        expect(select).toContain('finally');
        expect(select).toContain('await outboxDelete(mutationId)');
    });

    it('makes real unresolved writes reviewable, exportable, dismissible, and explicitly discardable', () => {
        const source = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        expect(source).toContain('reviewPendingChatWrites');
        expect(source).toContain('Download recovery copy');
        expect(source).toContain('Discard pending changes');
        expect(source).toContain('discardChatOutboxMutations(records)');
        expect(source).toContain('closeButton: true');
        expect(source).toContain('Click this notice to review it.');
    });
});

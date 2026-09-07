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

    it('auto-discards unresolved browser writes on load instead of blocking on a review toast', () => {
        const source = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        const start = source.indexOf('async function firstLoadInit');
        const init = source.slice(start, source.indexOf('const initLoaderOverlay', start));
        expect(init).toContain('discardChatOutboxMutations(unresolvedChatWrites)');
        expect(init).not.toContain('Click this notice to review it.');
        expect(init).not.toContain('reviewPendingChatWrites');
    });
});

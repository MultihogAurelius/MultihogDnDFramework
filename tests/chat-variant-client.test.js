import { afterEach, describe, expect, test, jest } from '@jest/globals';

import { clearChatIdentity, getChatIdentity, selectSqliteMessageSwipe, setLoadedChatIdentity }
    from '../public/scripts/chat-state-client.js';

const CHAT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VARIANT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function response(body, status = 200) {
    return { ok: status < 400, status, json: async () => body };
}

describe('SQLite message-swipe client', () => {
    afterEach(() => { clearChatIdentity(); jest.restoreAllMocks(); });

    test('selects the immutable ID advertised for a swipe slot and adopts the acknowledged revision', async () => {
        setLoadedChatIdentity({ chatId: CHAT_ID, name: 'Campaign', revision: 3, loadToken: 'token' });
        const requests = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return url.endsWith('/variants/list')
                ? response({ chatId: CHAT_ID, messageId: MESSAGE_ID,
                    variants: [{ swipeId: 0, variantId: 'old' }, { swipeId: 1, variantId: VARIANT_ID }] })
                : response({ chatId: CHAT_ID, messageId: MESSAGE_ID, variantId: VARIANT_ID,
                    revision: 4, loadToken: 'next-token', message: { message_id: MESSAGE_ID, mes: 'B' } });
        };
        try {
            const result = await selectSqliteMessageSwipe({ messageId: MESSAGE_ID, swipeId: 1, headers: {} });
            expect(result.message.mes).toBe('B');
            expect(requests.map(item => item.url)).toEqual(['/api/chats/variants/list', '/api/chats/variants/select']);
            expect(requests[1].body).toMatchObject({ chatId: CHAT_ID, messageId: MESSAGE_ID,
                variantId: VARIANT_ID, expectedRevision: 3, loadToken: 'token' });
            expect(getChatIdentity()).toMatchObject({ revision: 4, loadToken: 'next-token' });
        } finally { globalThis.fetch = originalFetch; }
    });

    test('a missing committed slot never sends a mutation', async () => {
        setLoadedChatIdentity({ chatId: CHAT_ID, name: 'Campaign', revision: 3, loadToken: 'token' });
        const originalFetch = globalThis.fetch;
        const requests = [];
        globalThis.fetch = async (url) => {
            requests.push(url);
            return response({ variants: [{ swipeId: 0, variantId: VARIANT_ID }] });
        };
        try {
            await expect(selectSqliteMessageSwipe({ messageId: MESSAGE_ID, swipeId: 1, headers: {} }))
                .rejects.toMatchObject({ code: 'MESSAGE_VARIANT_NOT_FOUND' });
            expect(requests).toEqual(['/api/chats/variants/list']);
            expect(getChatIdentity().revision).toBe(3);
        } finally { globalThis.fetch = originalFetch; }
    });
});

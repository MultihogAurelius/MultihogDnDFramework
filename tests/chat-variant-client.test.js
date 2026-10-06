import { afterEach, describe, expect, test, jest } from '@jest/globals';

import { branchSqliteChat, clearChatIdentity, deleteSqliteMessageSwipe, getChatIdentity, selectSqliteMessageSwipe, setLoadedChatIdentity }
    from '../public/scripts/chat-state-client.js';

const CHAT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MESSAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VARIANT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function response(body, status = 200) {
    return { ok: status < 400, status, json: async () => body };
}

describe('SQLite message-swipe client', () => {
    afterEach(() => { clearChatIdentity(); jest.restoreAllMocks(); });

    test('branches the captured source without adopting a new active chat identity', async () => {
        setLoadedChatIdentity({ chatId: CHAT_ID, name: 'Original', revision: 3, loadToken: 'original-token' });
        const identity = getChatIdentity();
        setLoadedChatIdentity({ chatId: VARIANT_ID, name: 'New active chat', revision: 8, loadToken: 'new-token' });
        const originalFetch = globalThis.fetch;
        let body;
        globalThis.fetch = async (url, init) => {
            body = JSON.parse(init.body);
            return url.endsWith('/variants/list') ? response({ selectedVariantId: VARIANT_ID, variants: [{ swipeId: 0, variantId: VARIANT_ID }] })
                : response({ chatId: body.targetChatId, revision: 1 });
        };
        try {
            await branchSqliteChat({ name: 'Branch', throughMessageId: MESSAGE_ID, identity, headers: {} });
            expect(body).toMatchObject({ sourceChatId: CHAT_ID, throughMessageId: MESSAGE_ID, throughVariantId: VARIANT_ID,
                expectedRevision: 3, loadToken: 'original-token' });
            expect(getChatIdentity()).toMatchObject({ chatId: VARIANT_ID, revision: 8, loadToken: 'new-token' });
        } finally { globalThis.fetch = originalFetch; }
    });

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

    test('deletion uses the immutable variant and adopts only an acknowledged revision', async () => {
        setLoadedChatIdentity({ chatId: CHAT_ID, name: 'Campaign', revision: 3, loadToken: 'token' });
        const requests = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return url.endsWith('/variants/list')
                ? response({ variants: [{ swipeId: 1, variantId: VARIANT_ID }] })
                : response({ chatId: CHAT_ID, messageId: MESSAGE_ID, revision: 4, loadToken: 'next-token',
                    message: { message_id: MESSAGE_ID, swipe_id: 0, swipes: ['A'] } });
        };
        try {
            const result = await deleteSqliteMessageSwipe({ messageId: MESSAGE_ID, swipeId: 1, headers: {} });
            expect(result.message.swipes).toEqual(['A']);
            expect(requests.map(item => item.url)).toEqual(['/api/chats/variants/list', '/api/chats/variants/delete']);
            expect(requests[1].body).toMatchObject({ chatId: CHAT_ID, messageId: MESSAGE_ID,
                variantId: VARIANT_ID, expectedRevision: 3, loadToken: 'token' });
            expect(getChatIdentity()).toMatchObject({ revision: 4, loadToken: 'next-token' });
        } finally { globalThis.fetch = originalFetch; }
    });

    test('a failed deletion leaves the acknowledged revision unchanged and fails closed on conflict', async () => {
        setLoadedChatIdentity({ chatId: CHAT_ID, name: 'Campaign', revision: 3, loadToken: 'token' });
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url) => url.endsWith('/variants/list')
            ? response({ variants: [{ swipeId: 0, variantId: VARIANT_ID }] })
            : response({ error: 'The chat changed after it was loaded.', code: 'REVISION_CONFLICT' }, 409);
        try {
            await expect(deleteSqliteMessageSwipe({ messageId: MESSAGE_ID, swipeId: 0, headers: {} }))
                .rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
            expect(getChatIdentity()).toMatchObject({ revision: 3, state: 'conflict' });
        } finally { globalThis.fetch = originalFetch; }
    });
});

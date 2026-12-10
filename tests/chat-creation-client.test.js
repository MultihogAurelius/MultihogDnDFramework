import { afterEach, expect, jest, test } from '@jest/globals';
import { clearChatIdentity, createSqliteChat, getChatIdentity, getChatViewSignal, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

const originalFetch = globalThis.fetch;
const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const name = 'Fantasy Campaign';
const receipt = { chatId, name, revision: 1, loadToken: 'created-token' };
const request = { chatId, name, kind: 'character', ownerKey: 'Game Master', metadata: {}, messages: [], headers: {}, mutationId: 'create-campaign' };
const response = body => ({ ok: true, status: 200, json: async () => body });
afterEach(() => { globalThis.fetch = originalFetch; clearChatIdentity(); });

test('retrying a blank campaign create sends the same UUID and mutation without activating it early', async () => {
    globalThis.fetch = jest.fn().mockRejectedValueOnce(new Error('Lost acknowledgement')).mockResolvedValueOnce(response(receipt));
    await expect(createSqliteChat({ ...request, activate: false })).rejects.toThrow('Lost acknowledgement');
    expect(await createSqliteChat({ ...request, activate: false })).toEqual(receipt);
    const [first, second] = globalThis.fetch.mock.calls;
    expect(second).toEqual(first);
    expect(JSON.parse(first[1].body)).toMatchObject({ chatId, mutationId: 'create-campaign', messages: [] });
    expect(getChatIdentity().state).toBe('unloaded');
});

test('a late create acknowledgement cannot change the campaign after navigation', async () => {
    const signal = getChatViewSignal();
    globalThis.fetch = jest.fn(async () => {
        setLoadedChatIdentity({ chatId: 'another-campaign', revision: 1, loadToken: 'other-token' });
        return response(receipt);
    });
    expect(await createSqliteChat({ ...request, signal })).toEqual(receipt);
    expect(getChatIdentity().chatId).toBe('another-campaign');
});

test('creation rejects an acknowledgement for a different chat before publishing it', async () => {
    globalThis.fetch = jest.fn(async () => response({ ...receipt, chatId: 'different-campaign' }));
    await expect(createSqliteChat(request)).rejects.toThrow('could not be verified');
    expect(getChatIdentity().state).toBe('unloaded');
});

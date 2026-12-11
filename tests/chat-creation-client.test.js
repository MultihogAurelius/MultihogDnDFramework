import { afterEach, expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { clearChatIdentity, createSqliteChat, deleteSqliteChat, getChatIdentity, getChatViewSignal, saveSqliteChatSnapshot, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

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

function newCharacterChatAction(saveChatConditional) {
    const source = readFileSync(new URL('../public/script.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('export async function doNewChat(');
    const action = source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', '');
    const dependencies = {
        getChatIdentity, getChatViewSignal, createSqliteChat, deleteSqliteChat, saveChatConditional, setLoadedChatIdentity,
        waitUntilCondition: jest.fn(), debounce_timeout: { extended: 0 }, getRequestHeaders: () => ({}),
        appStateClient: { guardChatChange: jest.fn() }, characters: [{ name: 'Narrator', avatar: 'narrator.png' }],
        humanizedDateTime: () => 'new chat', clearChat: jest.fn(), getChatResult: jest.fn(), createOrEditCharacter: jest.fn(),
        eventSource: { emit: jest.fn() }, event_types: { CHAT_CREATED: 'chat-created' },
        getCurrentChatId: () => getChatIdentity().chatId, getCurrentChatName: () => getChatIdentity().name,
    };
    return new Function(...Object.keys(dependencies), `
        let selected_group = '', this_chid = 0, menu_type = '', isChatSaving = false, chat_metadata;
        ${action}
        return doNewChat;
    `)(...Object.values(dependencies));
}

test('new chat deletes the original UUID using the revision and token acknowledged by its save', async () => {
    setLoadedChatIdentity(receipt);
    const saved = { ...receipt, revision: 2, loadToken: 'saved-token' };
    const fetchMock = jest.fn(async (url, { body }) => {
        const requestBody = JSON.parse(body);
        switch (url) {
            case '/api/chats/save': return response(saved);
            case '/api/chats/create': return response({ ...receipt, chatId: requestBody.chatId, name: requestBody.name });
            case '/api/chats/delete': return response({ chatId, revision: 3, deleted: true });
            default: throw new Error(`Unexpected request: ${url}`);
        }
    });
    global.fetch = fetchMock;
    const doNewChat = newCharacterChatAction(() => saveSqliteChatSnapshot({ messages: [], metadata: {}, headers: {} }));

    await doNewChat({ deleteCurrentChat: true });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/chats/save', '/api/chats/create', '/api/chats/delete']);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({
        chatId, expectedRevision: saved.revision, loadToken: saved.loadToken,
    });
    expect(getChatIdentity()).toMatchObject({ name: 'Narrator - new chat', state: 'loaded' });
    expect(getChatIdentity().chatId).not.toBe(chatId);
});

test('new chat stops the replacement when the source save fails', async () => {
    setLoadedChatIdentity(receipt);
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const save = jest.fn(async ({ throwOnError } = {}) => {
        if (throwOnError) throw new Error('The chat changed after it was loaded.');
    });
    const doNewChat = newCharacterChatAction(save);

    await expect(doNewChat({ deleteCurrentChat: true })).rejects.toThrow('The chat changed after it was loaded.');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getChatIdentity()).toMatchObject(receipt);
});

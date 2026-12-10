import { afterEach, jest, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { clearChatIdentity, getChatIdentity, getChatViewSignal, saveSqliteChatSnapshot, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';

// Execute the actual core entry point with only its external collaborators supplied.
const source = readFileSync(new URL('../public/script.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('export async function printMessages()');
const implementation = source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', '');
function fixture({ ready = async () => {}, aborted = false } = {}) {
    const signal = { aborted }, identity = { state: 'loaded', chatId: 'chat-a', revision: 7 };
    const notify = jest.fn(ready), render = jest.fn(async () => {}), scroll = jest.fn(), media = jest.fn();
    const dependencies = { getChatViewSignal: () => signal, getChatIdentity: () => identity, notifyFirstPartyChatOpened: notify,
        power_user: {}, chat: [{ mes: 'Committed text' }], chatElement: { append: jest.fn() }, redisplayChat: render,
        scrollChatToBottom: scroll, delay: async () => {}, debounce_timeout: { short: 0 }, scrollOnMediaLoad: media };
    const print = new Function(...Object.keys(dependencies), `${implementation}; return printMessages;`)(...Object.values(dependencies));
    return { print, signal, identity, notify, render, scroll, media };
}
test('core rendering waits for campaign adoption before invoking message renderers', async () => {
    let finish;
    const f = fixture({ ready: () => new Promise(resolve => { finish = resolve; }) });
    const pending = f.print();
    expect(f.notify).toHaveBeenCalledWith(f.identity);
    expect(f.render).not.toHaveBeenCalled();
    finish(); await pending;
    expect(f.render).toHaveBeenCalledTimes(1);
    expect(f.render).toHaveBeenCalledWith({ startIndex: 0, fade: false });
    expect(f.scroll).toHaveBeenCalledTimes(1);
});
test('failed campaign loading never renders against previous campaign state', async () => {
    const f = fixture({ ready: async () => { throw new Error('Campaign unavailable'); } });
    await expect(f.print()).rejects.toThrow('Campaign unavailable');
    expect(f.render).not.toHaveBeenCalled(); expect(f.scroll).not.toHaveBeenCalled();
});
test('navigation while awaiting campaign adoption cancels the obsolete render', async () => {
    let finish;
    const f = fixture({ ready: () => new Promise(resolve => { finish = resolve; }) });
    const pending = f.print(); f.signal.aborted = true; finish(); await pending;
    expect(f.render).not.toHaveBeenCalled(); expect(f.scroll).not.toHaveBeenCalled();
});
test('the unloaded welcome view also passes its explicit identity through the lifecycle', async () => {
    const f = fixture(); f.identity.state = 'unloaded'; f.identity.chatId = null;
    await f.print(); expect(f.notify).toHaveBeenCalledWith(f.identity); expect(f.render).toHaveBeenCalledTimes(1);
});

const originalFetch = global.fetch;
afterEach(() => {
    global.fetch = originalFetch;
    clearChatIdentity();
});

test('closing a loaded chat hands an unloaded identity to the welcome screen', async () => {
    setLoadedChatIdentity({ chatId: 'campaign', name: 'Empty chat', revision: 3, loadToken: 'revision-three' });
    const previousSignal = getChatViewSignal();
    const clearChat = jest.fn();
    const openChatView = jest.fn();
    const emit = jest.fn();
    const appStateClient = { guardChatChange: jest.fn(), completeChatChange: jest.fn() };
    const menuHeading = { text: jest.fn() };
    const external = {
        waitUntilCondition: jest.fn(), debounce_timeout: { extended: 0 }, appStateClient, clearChat, clearChatIdentity,
        resetSelectedGroup: jest.fn(), setCharacterId: jest.fn(), setCharacterName: jest.fn(),
        setActiveCharacter: jest.fn(), setActiveGroup: jest.fn(), select_rm_characters: jest.fn(),
        $: () => ({ children: () => menuHeading }), openChatView, getChatIdentity,
        getCurrentChatId: () => getChatIdentity().chatId || undefined,
        eventSource: { emit }, event_types: { CHAT_CHANGED: 'chat-changed' },
    };
    const first = source.indexOf('export async function closeCurrentChat()');
    const body = source.slice(first, source.indexOf('\n}', first) + 2).replace('export ', '');
    const close = new Function(...Object.keys(external), `
        let is_send_press = false, isChatSaving = false, this_edit_mes_id, chat_metadata, selected_button;
        ${body}
        return closeCurrentChat;
    `)(...Object.values(external));

    await expect(close()).resolves.toBe(true);
    expect(appStateClient.guardChatChange).toHaveBeenCalledWith('');
    expect(clearChat).toHaveBeenCalledWith({ clearData: true });
    expect(previousSignal.aborted).toBe(true);
    expect(openChatView).toHaveBeenCalledWith(expect.objectContaining({ state: 'unloaded', chatId: '', loadToken: '' }));
    expect(emit).toHaveBeenCalledWith('chat-changed', undefined);
    expect(appStateClient.completeChatChange).toHaveBeenCalledWith(undefined);
});

function tailDeletionFixture() {
    const identity = setLoadedChatIdentity({ chatId: 'campaign', revision: 3, loadToken: 'revision-three' });
    const signal = getChatViewSignal();
    const chat = [{ message_id: 'greeting', mes: 'Greeting' }, { message_id: 'reply', mes: 'Reply' }];
    const chatMetadata = { tainted: false };
    const remove = jest.fn();
    const element = { nextAll: () => ({ remove }), remove };
    const refresh = jest.fn();
    const emit = jest.fn();
    const error = jest.fn();
    const external = {
        chat, chat_metadata: chatMetadata, getChatIdentity, saveSqliteChatSnapshot,
        waitUntilCondition: async () => {}, DEFAULT_SAVE_EDIT_TIMEOUT: 0, activeServerRunId: null,
        getRequestHeaders: () => ({}), cancelDebouncedChatSave: jest.fn(), updateViewMessageIds: jest.fn(), saveTokenCache: jest.fn(),
        chatElement: { 0: { scrollHeight: 20 }, find: () => element, scrollTop: jest.fn() },
        refreshFirstPartyCampaign: refresh, eventSource: { emit }, event_types: { MESSAGE_DELETED: 'deleted' },
        toastr: { error }, console: { error: jest.fn() }, t: strings => strings[0],
    };
    const first = source.indexOf('async function deleteChatTail(');
    const body = source.slice(first, source.indexOf('\n}', first) + 2);
    const removeTail = new Function(...Object.keys(external), `let isChatSaving = false; ${body}; return deleteChatTail;`)(...Object.values(external));
    return { removeTail: (first = 1) => removeTail(first, signal), chat, chatMetadata, identity, remove, refresh, emit, error };
}

test('delete tail waits for server acknowledgement before changing chat or notifying extensions', async () => {
    const f = tailDeletionFixture();
    let acknowledge;
    global.fetch = jest.fn(() => new Promise(resolve => { acknowledge = resolve; }));
    const pending = f.removeTail();
    await new Promise(resolve => setImmediate(resolve));
    expect(f.chat).toHaveLength(2);
    expect(f.chatMetadata.tainted).toBe(false);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalled();
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/chats/save');
    expect(JSON.parse(options.body).chat.slice(1)).toEqual([f.chat[0]]);
    expect(JSON.parse(options.body)).not.toHaveProperty('clearConfirmation');
    acknowledge({ ok: true, json: async () => ({ chatId: f.identity.chatId, revision: 4, loadToken: 'revision-four' }) });
    await pending;
    expect(f.chat).toHaveLength(1);
    expect(f.chatMetadata.tainted).toBe(true);
    expect(f.remove).toHaveBeenCalled();
    expect(f.refresh).toHaveBeenCalledWith(f.identity.chatId);
    expect(f.emit).toHaveBeenCalledWith('deleted', 1);
});

test('confirming deletion from the first message explicitly authorizes an empty chat', async () => {
    const f = tailDeletionFixture();
    global.fetch = jest.fn(async () => ({
        ok: true, json: async () => ({ chatId: f.identity.chatId, revision: 4, loadToken: 'revision-four' }),
    }));
    await f.removeTail(0);
    const [, options] = global.fetch.mock.calls[0];
    expect(JSON.parse(options.body)).toMatchObject({
        clearConfirmation: 'CLEAR_CHAT', chat: [{ chat_metadata: { tainted: true } }],
    });
    expect(f.chat).toHaveLength(0);
    expect(f.emit).toHaveBeenCalledWith('deleted', 0);
});

test('a campaign rewind conflict leaves the visible chat and its loaded revision available', async () => {
    const f = tailDeletionFixture();
    global.fetch = jest.fn(async () => ({
        ok: false, status: 409, json: async () => ({ code: 'CHAT_REWIND_CONFLICT', error: 'Lore entry conflict' }),
    }));
    await f.removeTail();
    expect(f.chat).toHaveLength(2);
    expect(f.chatMetadata.tainted).toBe(false);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalled();
    expect(f.error).toHaveBeenCalledWith('Lore entry conflict', 'Messages not deleted');
    expect(getChatIdentity()).toEqual(f.identity);
});

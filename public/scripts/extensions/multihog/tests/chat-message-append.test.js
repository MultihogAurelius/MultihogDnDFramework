import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createSqliteChatMessageAppend, clearChatIdentity, getChatIdentity, setLoadedChatIdentity } from '../../../chat-state-client.js';

const messageId = '508aa7d4-1195-4f26-b876-03777d0807db';
const identity = { chatId: 'chat', revision: 2, loadToken: 'token' };
const message = () => ({ message_id: messageId, mes: 'A roll', is_system: true, extra: { custom: 'preserved' } });
const response = body => ({ ok: true, json: async () => ({ chatId: body.chatId, revision: body.expectedRevision + 1,
    loadToken: 'next', createdMessageIds: { [messageId]: messageId }, affectedMessageIds: [messageId] }) });
beforeEach(() => {
    setLoadedChatIdentity(identity);
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => response(JSON.parse(options.body))));
});
afterEach(() => { clearChatIdentity(); vi.unstubAllGlobals(); });
it('appends only its captured row and retries the exact envelope after an uncertain response', async () => {
    const payload = message();
    const task = createSqliteChatMessageAppend({ message: payload }); payload.extra.custom = 'changed';
    fetch.mockRejectedValueOnce(new Error('Response lost'));
    await expect(task.commit()).rejects.toThrow('Response lost');
    expect(getChatIdentity().revision).toBe(2);
    expect(await task.commit()).toMatchObject({ revision: 3, detached: false });
    const bodies = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0].operations).toEqual([{ type: 'message.append', messageId, clientId: messageId,
        payload: { mes: 'A roll', is_system: true, extra: { custom: 'preserved' } } }]);
    await task.commit(); expect(fetch).toHaveBeenCalledTimes(2);
});
it('never adopts an acknowledgement into another chat', async () => {
    let finish; fetch.mockImplementationOnce((_url, options) => new Promise(resolve => { finish = () => resolve(response(JSON.parse(options.body))); }));
    const task = createSqliteChatMessageAppend({ message: message() }).commit();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    setLoadedChatIdentity({ chatId: 'other', revision: 9, loadToken: 'other' }); finish();
    expect(await task).toMatchObject({ detached: true });
    expect(getChatIdentity()).toMatchObject({ chatId: 'other', revision: 9 });
});
it('rejects another row acknowledgement and stale queued revisions', async () => {
    const task = createSqliteChatMessageAppend({ message: message() });
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ chatId: 'chat', revision: 3, loadToken: 'next',
        createdMessageIds: {}, affectedMessageIds: [] }) });
    await expect(task.commit()).rejects.toThrow('Invalid chat commit acknowledgement');
    expect(getChatIdentity().revision).toBe(2);
    setLoadedChatIdentity({ ...identity, revision: 4 });
    await expect(task.commit()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(fetch).toHaveBeenCalledOnce();
});
it('renders first-party system messages only after commit acknowledgement', () => {
    const source = readFileSync(new URL('../../../system-messages.js', import.meta.url), 'utf8')
        .split('export async function appendCommittedSystemMessage')[1];
    expect(source.indexOf('await mutation.commit()')).toBeLessThan(source.indexOf('chat.push(message)'));
    expect(source).toContain('if (!result.detached)');
});

import { afterEach, expect, jest, test } from '@jest/globals';
import { clearChatIdentity, createSqliteChatMetadataPatch, getChatIdentity, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';
const originalFetch = globalThis.fetch;
const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const load = () => setLoadedChatIdentity({ chatId, name: 'Campaign', revision: 3, loadToken: 'base-token' });
const response = body => ({ ok: true, status: 200, json: async () => body });
const ack = { chatId, revision: 4, loadToken: 'ack-token' };
afterEach(() => { globalThis.fetch = originalFetch; clearChatIdentity(); });
test('patches only named metadata fields and retries one captured envelope after a lost acknowledgement', async () => {
    load(); const requests = []; let lost = true;
    globalThis.fetch = jest.fn(async (url, init) => { requests.push({ url, body: JSON.parse(init.body) }); if (lost) { lost = false; throw new Error('lost acknowledgement'); } return response(ack); });
    const patch = { persona: 'avatar.png' }, action = createSqliteChatMetadataPatch({ patch, headers: {}, mutationId: 'original-mutation' });
    patch.persona = 'edited-after-capture';
    await expect(action.commit()).rejects.toThrow('lost acknowledgement');
    expect(await action.commit()).toMatchObject({ ...ack, detached: false });
    await action.commit(); expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(requests[0]).toEqual({ url: '/api/chats/commit', body: { chatId, expectedRevision: 3, loadToken: 'base-token', mutationId: 'original-mutation',
        operations: [{ type: 'metadata.patch', patch: { persona: 'avatar.png' } }] } });
    expect(getChatIdentity()).toMatchObject({ revision: 4, loadToken: 'ack-token' });
});
test('a queued patch never silently advances its revision after a preceding write', async () => {
    load(); let finish;
    globalThis.fetch = jest.fn(() => new Promise(resolve => { finish = () => resolve(response(ack)); }));
    const first = createSqliteChatMetadataPatch({ patch: { persona: 'one' } }), second = createSqliteChatMetadataPatch({ patch: { persona: 'two' } });
    const running = first.commit(); const pending = second.commit(); const rejection = expect(pending).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    await new Promise(resolve => setImmediate(resolve)); finish(); await running; await rejection;
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});
test('late acknowledgements cannot replace the newly loaded chat identity', async () => {
    load(); globalThis.fetch = async () => { setLoadedChatIdentity({ chatId: 'other', revision: 8, loadToken: 'other-token' }); return response(ack); };
    expect(await createSqliteChatMetadataPatch({ patch: { persona: 'avatar' } }).commit()).toMatchObject({ detached: true });
    expect(getChatIdentity()).toMatchObject({ chatId: 'other', revision: 8, loadToken: 'other-token' });
});
test.each([{ ...ack, chatId: 'foreign' }, { ...ack, revision: 9 }, { ...ack, loadToken: '' }])('malformed acknowledgement fails closed: %j', async invalid => {
    load(); globalThis.fetch = async () => response(invalid);
    await expect(createSqliteChatMetadataPatch({ patch: { persona: 'avatar' } }).commit()).rejects.toThrow('Invalid chat metadata acknowledgement');
    expect(getChatIdentity().revision).toBe(3);
});
test('invalid metadata and failed loads cannot prepare a write', () => {
    clearChatIdentity(); expect(() => createSqliteChatMetadataPatch({ patch: { persona: 'avatar' } })).toThrow(expect.objectContaining({ code: 'LOAD_TOKEN_REQUIRED' }));
    load(); for (const patch of [[], null, {}, { storage: {} }, JSON.parse('{"__proto__":{}}')]) expect(() => createSqliteChatMetadataPatch({ patch })).toThrow();
});

import { expect, test } from '@jest/globals';
import fs from 'node:fs';
import { openChatReference, selectListedGroupChat } from '../public/scripts/chat-reference-navigation.js';

test('a character branch opens by UUID even when its displayed label is stale or resembles another identifier', async () => {
    const chats = new Map([['branch-uuid', { name: 'Renamed branch', messages: ['Preserved'] }], ['other-uuid', { name: 'Old branch label', messages: ['Other chat'] }]]);
    let loaded;
    const openCharacterChat = async (label, id) => {
        // Reproduce the real distinction: the name route cannot find a UUID passed as a filename.
        const result = id ? chats.get(id) : [...chats.values()].find(chat => chat.name === label);
        if (!result) throw new Error('Chat not found'); loaded = result;
    };
    await expect(openCharacterChat('branch-uuid')).rejects.toThrow('Chat not found');
    await openChatReference({ chatId: 'branch-uuid', label: 'Old branch label' }, { openCharacterChat });
    expect(loaded).toEqual({ name: 'Renamed branch', messages: ['Preserved'] });
});
test('a group branch selects by UUID and missing immutable identity fails before any navigation', async () => {
    const calls = [], openGroupChat = async (...args) => { calls.push(args); };
    await openChatReference({ chatId: 'branch-uuid', label: 'Human title' }, { groupId: 'group-uuid', openGroupChat });
    expect(calls).toEqual([['group-uuid', 'branch-uuid']]);
    await expect(openChatReference({ label: 'Only a title' }, { groupId: 'group-uuid', openGroupChat })).rejects.toThrow('immutable');
    expect(calls).toHaveLength(1);
});
test('explicit group navigation overrides current selection and never resolves a title as identity', () => {
    const chats = [{ chatId: 'a', name: 'b' }, { chatId: 'b', name: 'Other', current: true }];
    expect(selectListedGroupChat(chats, 'a', 'b')).toBe(chats[0]);
    expect(selectListedGroupChat(chats, null, 'a')).toBe(chats[1]);
    expect(() => selectListedGroupChat(chats, 'missing', 'b')).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
    expect(() => selectListedGroupChat(chats, 'Other')).toThrow('not found');
    expect(selectListedGroupChat([{ chatId: 'a' }, { chatId: 'b' }], null, 'b').chatId).toBe('b');
    expect(selectListedGroupChat([])).toBeUndefined();
});
test('the native branch action retains a typed target while the public Timelines helper keeps returning a UUID', () => {
    const source = fs.readFileSync(new URL('../public/scripts/bookmarks.js', import.meta.url), 'utf8');
    expect(source).toContain('return (await createBranchReference(mesId, { swipeId, sourceChatId }))?.chatId;');
    expect(source).toContain('await openChatReference(reference, { groupId, openGroupChat, openCharacterChat });');
    expect(source).not.toContain('await openCharacterChat(fileName);');
});

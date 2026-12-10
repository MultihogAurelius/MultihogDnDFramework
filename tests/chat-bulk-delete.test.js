import { expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import {
    ChatBulkSelectionState,
    executeBulkChatDelete,
    getChatSelectionKey,
} from '../public/scripts/chat-bulk-delete.js';

function makeChatItem(index, overrides = {}) {
    return {
        chatId: `chat-${index}`,
        fileName: `Chat ${index}`,
        revision: index,
        loadToken: `token-${index}`,
        ...overrides,
    };
}

test('getChatSelectionKey prefers chatId and falls back to fileName', () => {
    expect(getChatSelectionKey({ chatId: 'cid-1', fileName: 'Chat A' })).toBe('cid-1');
    expect(getChatSelectionKey({ chatId: '', fileName: 'Chat B' })).toBe('Chat B');
    expect(getChatSelectionKey({})).toBe('');
});

test('ChatBulkSelectionState enters, toggles mode, and resets selections/anchor on exit', () => {
    const state = new ChatBulkSelectionState();
    const items = [makeChatItem(1), makeChatItem(2)];

    expect(state.isActive).toBe(false);
    expect(state.toggleMode()).toBe(true);
    expect(state.isActive).toBe(true);

    state.toggleItem(items[0], items);
    expect(state.isSelected('chat-1')).toBe(true);
    expect(state.lastAnchorKey).toBe('chat-1');

    expect(state.toggleMode()).toBe(false);
    expect(state.isActive).toBe(false);
    expect(state.getSelectedItems()).toEqual([]);
    expect(state.lastAnchorKey).toBeNull();

    state.enter();
    state.toggleItem(items[1], items);
    state.exit();
    expect(state.isActive).toBe(false);
    expect(state.getSelectedItems()).toEqual([]);
});

test('ChatBulkSelectionState toggles individual items and refreshes metadata on syncVisibleMetadata', () => {
    const state = new ChatBulkSelectionState();
    state.enter();

    const item1 = makeChatItem(1, { revision: 1, loadToken: 'old-token' });
    const item2 = makeChatItem(2);
    const items = [item1, item2];

    state.toggleItem(item1, items);
    state.toggleItem(item2, items);
    expect(state.getSelectedItems().map(x => x.chatId)).toEqual(['chat-1', 'chat-2']);

    state.toggleItem(item2, items);
    expect(state.isSelected('chat-2')).toBe(false);

    state.syncVisibleMetadata([makeChatItem(1, { revision: 9, loadToken: 'new-token' }), item2]);
    expect(state.getSelectedItems()).toEqual([
        { key: 'chat-1', chatId: 'chat-1', fileName: 'Chat 1', revision: 9, loadToken: 'new-token' },
    ]);
});

test('ChatBulkSelectionState supports Shift+Click forward, backward, and deselection ranges', () => {
    const state = new ChatBulkSelectionState();
    state.enter();
    const items = [makeChatItem(1), makeChatItem(2), makeChatItem(3), makeChatItem(4), makeChatItem(5)];

    // Forward range selection: 2 -> 4
    state.toggleItem(items[1], items);
    state.toggleItem(items[3], items, { shiftKey: true });
    expect(state.getSelectedItems().map(x => x.chatId)).toEqual(['chat-2', 'chat-3', 'chat-4']);

    // Backward range selection: anchor is 4, shift-click 1 selects 1..4
    state.toggleItem(items[0], items, { shiftKey: true });
    expect(state.getSelectedItems().map(x => x.chatId).sort()).toEqual(['chat-1', 'chat-2', 'chat-3', 'chat-4']);

    // Range deselection: click 2 (deselects 2, anchor=2), shift-click 4 (4 is currently selected -> deselects 2..4)
    state.toggleItem(items[1], items);
    expect(state.isSelected('chat-2')).toBe(false);
    state.toggleItem(items[3], items, { shiftKey: true });
    expect(state.getSelectedItems().map(x => x.chatId)).toEqual(['chat-1']);
});

test('ChatBulkSelectionState setVisibleSelection preserves off-filter selections and summarizes visible state', () => {
    const state = new ChatBulkSelectionState();
    state.enter();
    const allItems = [makeChatItem(1), makeChatItem(2), makeChatItem(3)];

    // Select item 1 while unfiltered
    state.toggleItem(allItems[0], allItems);

    // Filter shows only items 2 and 3
    const filtered = [allItems[1], allItems[2]];
    expect(state.getVisibleSelectionSummary(filtered)).toEqual({
        visibleCount: 2,
        visibleSelectedCount: 0,
        totalSelected: 1,
        allVisibleSelected: false,
        someVisibleSelected: false,
    });

    // Select item 2 -> indeterminate
    state.toggleItem(allItems[1], filtered);
    expect(state.getVisibleSelectionSummary(filtered)).toEqual({
        visibleCount: 2,
        visibleSelectedCount: 1,
        totalSelected: 2,
        allVisibleSelected: false,
        someVisibleSelected: true,
    });

    // Select all visible -> item 1 remains selected too
    state.setVisibleSelection(filtered, true);
    expect(state.getVisibleSelectionSummary(filtered)).toEqual({
        visibleCount: 2,
        visibleSelectedCount: 2,
        totalSelected: 3,
        allVisibleSelected: true,
        someVisibleSelected: false,
    });

    // Deselect visible -> item 1 still preserved
    state.setVisibleSelection(filtered, false);
    expect(state.getSelectedItems().map(x => x.chatId)).toEqual(['chat-1']);
    expect(state.getVisibleSelectionSummary([])).toEqual({
        visibleCount: 0,
        visibleSelectedCount: 0,
        totalSelected: 1,
        allVisibleSelected: false,
        someVisibleSelected: false,
    });
});

test('executeBulkChatDelete deletes non-current character chats sequentially without replacing active chat', async () => {
    const callOrder = [];
    const deleteCharacterChat = jest.fn(async (identity) => {
        callOrder.push(`delete:${identity.chatId}`);
    });
    const replaceActiveCharacterChat = jest.fn(async () => {
        callOrder.push('replace');
    });

    const result = await executeBulkChatDelete({
        items: [makeChatItem(1), makeChatItem(2)],
        isGroup: false,
        currentChatId: 'chat-active',
        getCurrentIdentity: () => ({ chatId: 'chat-active', name: 'Active', revision: 5, loadToken: 'live' }),
        deleteCharacterChat,
        replaceActiveCharacterChat,
        deleteGroupChatsBatch: jest.fn(),
    });

    expect(result).toEqual({ deletedCount: 2, failed: [], deletedCurrent: false });
    expect(callOrder).toEqual(['delete:chat-1', 'delete:chat-2']);
    expect(replaceActiveCharacterChat).not.toHaveBeenCalled();
});

test('executeBulkChatDelete deletes all selected character chats first and replaces active chat once at the end', async () => {
    const callOrder = [];
    const items = [makeChatItem(1), makeChatItem(2), makeChatItem(3)];
    const deleteCharacterChat = jest.fn(async (identity) => {
        callOrder.push(`delete:${identity.chatId}:${identity.loadToken}`);
    });
    const replaceActiveCharacterChat = jest.fn(async () => {
        callOrder.push('replace');
    });

    const result = await executeBulkChatDelete({
        items,
        isGroup: false,
        currentChatId: 'chat-2',
        getCurrentIdentity: () => ({ chatId: 'chat-2', name: 'Chat 2', revision: 99, loadToken: 'live-token-2' }),
        deleteCharacterChat,
        replaceActiveCharacterChat,
        deleteGroupChatsBatch: jest.fn(),
    });

    expect(result).toEqual({ deletedCount: 3, failed: [], deletedCurrent: true });
    expect(callOrder).toEqual([
        'delete:chat-1:token-1',
        'delete:chat-2:live-token-2',
        'delete:chat-3:token-3',
        'replace',
    ]);
    expect(replaceActiveCharacterChat).toHaveBeenCalledTimes(1);
});

test('executeBulkChatDelete continues on partial failure and skips replacement if active chat failed', async () => {
    const items = [makeChatItem(1), makeChatItem(2), makeChatItem(3)];
    const err = new Error('Revision conflict');
    const deleteCharacterChat = jest.fn(async (identity) => {
        if (identity.chatId === 'chat-2') {
            throw err;
        }
    });
    const replaceActiveCharacterChat = jest.fn();

    const result = await executeBulkChatDelete({
        items,
        isGroup: false,
        currentChatId: 'chat-2',
        getCurrentIdentity: () => ({ chatId: 'chat-2', name: 'Chat 2', revision: 2, loadToken: 'token-2' }),
        deleteCharacterChat,
        replaceActiveCharacterChat,
        deleteGroupChatsBatch: jest.fn(),
    });

    expect(result.deletedCount).toBe(2);
    expect(result.deletedCurrent).toBe(false);
    expect(result.failed).toEqual([{ item: items[1], error: err }]);
    expect(replaceActiveCharacterChat).not.toHaveBeenCalled();
});

test('executeBulkChatDelete delegates group chats to deleteGroupChatsBatch', async () => {
    const items = [makeChatItem(1), makeChatItem(2)];
    const deleteGroupChatsBatch = jest.fn(async () => ({
        deleted: [items[0]],
        failed: [{ item: items[1], error: new Error('fail') }],
        deletedCurrent: true,
    }));

    const result = await executeBulkChatDelete({
        items,
        isGroup: true,
        currentChatId: 'chat-1',
        getCurrentIdentity: jest.fn(),
        deleteCharacterChat: jest.fn(),
        replaceActiveCharacterChat: jest.fn(),
        deleteGroupChatsBatch,
    });

    expect(deleteGroupChatsBatch).toHaveBeenCalledWith(items);
    expect(result.deletedCount).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.deletedCurrent).toBe(true);
});

test('Chat History HTML and bookmark click guard are wired cleanly without altering past_chat_template', () => {
    const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const popupStart = indexHtml.indexOf('<div id="select_chat_popup">');
    const popupEnd = indexHtml.indexOf('<div id="background_template"');
    const popupHtml = indexHtml.slice(popupStart, popupEnd);

    expect(popupHtml).toContain('id="bulkDeleteChatsButton"');
    expect(popupHtml).toContain('id="bulk_delete_chats_bar"');
    expect(popupHtml).toContain('id="bulk_delete_select_all"');
    expect(popupHtml).toContain('id="bulk_delete_chats_confirm"');
    expect(popupHtml).toContain('id="bulk_delete_chats_cancel"');

    const templateStart = indexHtml.indexOf('<div id="past_chat_template"');
    const templateEnd = indexHtml.indexOf('<div id="tag_view_template"');
    const templateHtml = indexHtml.slice(templateStart, templateEnd);
    expect(templateHtml).not.toContain('bulk_delete_chat_checkbox');

    const bookmarksSource = fs.readFileSync(new URL('../public/scripts/bookmarks.js', import.meta.url), 'utf8');
    expect(bookmarksSource).toContain('bulk_delete_mode');
});

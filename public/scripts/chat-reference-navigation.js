/** Labels are display hints; selecting a persisted chat always carries its immutable ID. */
export async function openChatReference(reference, { groupId, openGroupChat, openCharacterChat }) {
    if (!reference || typeof reference.chatId !== 'string' || !reference.chatId
        || typeof reference.label !== 'string') throw new TypeError('An immutable chat reference is required.');
    if (groupId) await openGroupChat(groupId, reference.chatId);
    else await openCharacterChat(reference.label, reference.chatId);
}

/** An explicit UUID is authoritative; startup may resume the owner's current chat. */
export function selectListedGroupChat(chats, requestedId = null, currentId = null) {
    if (requestedId !== null) {
        const selected = chats.find(chat => chat.chatId === requestedId);
        if (!selected) throw Object.assign(new Error('The requested group chat was not found.'), { code: 'CHAT_NOT_FOUND' });
        return selected;
    }
    return chats.find(chat => chat.current) || chats.find(chat => chat.chatId === currentId) || chats[0];
}

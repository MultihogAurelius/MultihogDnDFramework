/** Labels are display hints; selecting a persisted chat always carries its immutable ID. */
export async function openChatReference(reference, { groupId, openGroupChat, openCharacterChat }) {
    if (!reference || typeof reference.chatId !== 'string' || !reference.chatId
        || typeof reference.label !== 'string') throw new TypeError('An immutable chat reference is required.');
    if (groupId) await openGroupChat(groupId, reference.chatId);
    else await openCharacterChat(reference.label, reference.chatId);
}

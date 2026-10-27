import { createSqliteChatMetadataPatch, getChatIdentity } from './chat-state-client.js';

/** Native persona records stay native; only the acknowledged chat association is published. */
export async function commitPersonaChatLock({ avatarId, session, headers }, {
    identity = getChatIdentity, prepare = createSqliteChatMetadataPatch, isPersona, publish,
}) {
    session.assertCurrent();
    const chat = identity();
    if (chat.state !== 'loaded' || chat.chatId !== session.chatId) throw new Error('The persona lock campaign changed.');
    if (typeof avatarId !== 'string' || !avatarId || !isPersona(avatarId)) throw new Error('Select a registered persona before locking it to a chat.');
    const action = prepare({ identity: chat, patch: { persona: avatarId }, headers });
    const result = await action.commit();
    session.assertCurrent();
    if (result.detached || !isPersona(avatarId)) throw new Error('The persona lock was committed to its original chat. Reload before continuing.');
    publish(avatarId);
    return result;
}

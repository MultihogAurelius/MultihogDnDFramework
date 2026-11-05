import { branchChat } from '../../../../../bookmarks.js';
import { chat, this_chid } from '../../../../../../script.js';
import { selected_group } from '../../../../../group-chats.js';
import { Popup } from '../../../../../popup.js';
import { getChatIdentity, getChatViewSignal } from '../../../../../chat-state-client.js';
import { flushStateSaves } from '../../state/sqlite-state-store.js';
/** Create a transcript branch plus an independent SQLite campaign and lore scope. */
export async function branchCampaignChat() {
    const title = 'Branch Campaign';
    const loaded = getChatIdentity(), source = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision };
    const signal = getChatViewSignal();

    if (source.state !== 'loaded' || !source.chatId) {
        toastr.warning('No active chat to branch from.', title);
        return null;
    }
    if (chat.length === 0) {
        toastr.warning('The chat is empty — nothing to branch.', title);
        return null;
    }
    if (this_chid === undefined && !selected_group) {
        toastr.info('No character selected.', title);
        return null;
    }
    const throughMessageId = chat.at(-1)?.message_id;

    const confirmed = await Popup.show.confirm(title, `
        <div style="text-align:left;font-size:0.9em;line-height:1.5;">
            <p>This creates a SillyTavern <b>branch chat</b> and an independent copy of its Multihog campaign.</p>
            <p>The original chat and campaign remain unchanged.</p>
        </div>
    `).catch(() => false);
    if (!confirmed) return null;

    await flushStateSaves();

    let targetChatId = null;
    try {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== source.chatId || current.revision !== source.revision) {
            throw new Error('The source chat changed. Reopen Branch Campaign.');
        }
        const index = chat.findIndex(message => message.message_id === throughMessageId);
        if (!throughMessageId || index < 0) throw new Error('The source message is no longer available.');
        targetChatId = await branchChat(index);
    } catch (error) {
        console.error('[RPG Tracker] Transcript branch failed:', error);
    }
    if (!targetChatId) {
        toastr.error('SillyTavern could not create a branch chat.', title);
        return null;
    }

    try {
        toastr.success(
            `Branched to "${targetChatId}". Its campaign and lore scope are independent.`,
            title,
            { timeOut: 9000 },
        );
        return targetChatId;
    } catch (error) {
        console.error('[RPG Tracker] Branch Campaign failed:', error);
        toastr.error(
            `${error?.message || error}\nThe SQLite branch remains in the recycle-safe chat store.`,
            title,
            { timeOut: 12000 },
        );
        return null;
    }
}

import { createBranch } from '../../../../../bookmarks.js';
import { saveItemizedPrompts } from '../../../../../itemized-prompts.js';
import { runtimeState } from '../../app/runtime-state.js';
import {
    cloneCampaignDocument,
    remapBookKeyedKey,
    remapBookKeyedList,
    remapBookKeyedMap,
} from './branch-campaign-utils.js';

export {
    cloneCampaignDocument,
    remapBookKeyedKey,
    remapBookKeyedList,
    remapBookKeyedMap,
};

const pendingBranchSeeds = new Set();

export function isBranchSeedInProgress(chatId) {
    return Boolean(chatId && pendingBranchSeeds.has(String(chatId)));
}

export function clearBranchSeedGuard(chatId) {
    if (chatId) pendingBranchSeeds.delete(String(chatId));
}

/** Create a transcript branch plus an independent SQLite campaign and lore scope. */
export async function branchCampaignChat({ saveSettings }) {
    const context = SillyTavern.getContext();
    const title = 'Branch Campaign';
    const sourceChatId = runtimeState.currentChatId
        || context.getCurrentChatId?.()
        || context.chatId
        || '';

    if (!sourceChatId) {
        toastr.warning('No active chat to branch from.', title);
        return null;
    }
    if (!Array.isArray(context.chat) || context.chat.length === 0) {
        toastr.warning('The chat is empty — nothing to branch.', title);
        return null;
    }
    if (context.characterId === undefined && !context.groupId) {
        toastr.info('No character selected.', title);
        return null;
    }

    const confirmed = await context.Popup.show.confirm(title, `
        <div style="text-align:left;font-size:0.9em;line-height:1.5;">
            <p>This creates a SillyTavern <b>branch chat</b> and an independent copy of its Multihog campaign.</p>
            <p>The original chat and campaign remain unchanged.</p>
        </div>
    `).catch(() => false);
    if (!confirmed) return null;

    if (typeof globalThis._rpgFlushRawMemoChanges === 'function') globalThis._rpgFlushRawMemoChanges();
    if (typeof globalThis._rpgFlushAdventureCompanionForChat === 'function') {
        globalThis._rpgFlushAdventureCompanionForChat(sourceChatId);
    }
    await Promise.resolve(saveSettings(true));

    let targetChatId = null;
    try {
        targetChatId = await createBranch(context.chat.length - 1);
    } catch (error) {
        console.error('[RPG Tracker] Transcript branch failed:', error);
    }
    if (!targetChatId) {
        toastr.error('SillyTavern could not create a branch chat.', title);
        return null;
    }

    pendingBranchSeeds.add(String(targetChatId));
    try {
        try { await saveItemizedPrompts(targetChatId); } catch { /* non-fatal */ }
        if (context.groupId) await context.openGroupChat(context.groupId, targetChatId);
        else await context.openCharacterChat(targetChatId);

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
    } finally {
        setTimeout(() => clearBranchSeedGuard(targetChatId), 3000);
    }
}

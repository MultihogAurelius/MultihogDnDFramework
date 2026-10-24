/** Temporary field-save adapters for the two remaining map-panel controls. */
import { getActiveDatabaseCampaignId, saveCampaignFields } from './sqlite-state-store.js';

/** Identity accepted by the campaign store, never a name or mutable runtime/context fallback. */
export function getActiveChatId() { return getActiveDatabaseCampaignId() || null; }

function persistFields(fields, chatId = getActiveChatId()) {
    const write = saveCampaignFields(fields, { chatId });
    void write.catch(() => { /* Store retains failure; awaited callers still reject. */ });
    return write;
}

export function persistDungeonRevealState(chatId = getActiveChatId()) {
    return persistFields('dungeonMapRevealAll', chatId);
}

export function persistMapUpdaterDirectSettings(chatId = getActiveChatId()) {
    return persistFields(['mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen'], chatId);
}

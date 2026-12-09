import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { resolveCampaignPlayer } from '../extensions/multihog/src/state/player-identity.js';
import { lookupCustomPortraitSrc } from '../extensions/multihog/portrait-storage.js';
import { actorName } from './memo-actor-identity.js';

/** Read the currently loaded player's identity and, when needed, their shared portrait. */
export function readCampaignChatPlayer({ portrait = false } = {}) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId) return null;
    try {
        if (!readStateComponent('global-config', { fields: ['enabled'] }).value.enabled) return null;
        const chatId = identity.chatId;
        const tracker = readStateComponent('tracker', { chatId, fields: ['playerCharacter', 'currentMemo'] }).value;
        const player = resolveCampaignPlayer(tracker);
        if (!player.name && !player.bio) return null;
        if (!portrait) return player;
        const visuals = readStateComponent('visual', { chatId, fields: ['visualReferencesBySubjectId'] }).value;
        return { ...player, portrait: lookupCustomPortraitSrc(visuals, player.name, undefined, null, null, 'player') };
    } catch (error) {
        if (error.code === 'STATE_NOT_READY' || error.code === 'CAMPAIGN_NOT_LOADED') return null;
        throw error;
    }
}

/** Older messages used the sender's native persona thumbnail. Keep explicit non-persona images. */
export function isCampaignPlayerMessage(message, player) {
    if (!player || !message?.is_user) return false;
    if (message.extra?.multihogPlayer === true) return true;
    if (!player.name || actorName(message.name) !== actorName(player.name)) return false;
    return !message.force_avatar || /^\/thumbnail\?type=persona&file=|^\/?User(?:%20| )Avatars\//i.test(message.force_avatar);
}

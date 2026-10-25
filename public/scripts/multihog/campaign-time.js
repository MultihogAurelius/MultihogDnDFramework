import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { formatInWorldTime } from './time-format.js';

export function formatCurrentCampaignTime(minutes) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || !identity.chatId) return formatInWorldTime(minutes);
    const scheduler = readStateComponent('scheduler', { chatId: identity.chatId, fields: ['use24hTime', 'useDdMmYyFormat'] });
    if (scheduler.scopeId !== identity.chatId) throw new Error('The time-format campaign is not loaded.');
    return formatInWorldTime(minutes, scheduler.value);
}

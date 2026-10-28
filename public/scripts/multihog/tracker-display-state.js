import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent, readTrackerHistoryView } from '../extensions/multihog/src/state/sqlite-state-store.js';

const EMPTY_HISTORY = Object.freeze({ memos: Object.freeze([]), maps: Object.freeze([]), stale: false });
/** Small acknowledged slices for Tracker views, excluding all pending editor values. */
export function readTrackerDisplayState({ read = readStateComponent, history = readTrackerHistoryView, identity = getChatIdentity,
    layout = false } = {}) {
    const chat = identity();
    if (chat.state !== 'loaded' || !chat.chatId) return { chatId: null, tracker: { currentMemo: '', lastDelta: '', quests: [], combatDefeatedUi: [] },
        history: EMPTY_HISTORY, config: { syspromptModules: {}, xpBarAtBottom: false, panelLayoutMode: 'stack' } };
    const tracker = read('tracker', { chatId: chat.chatId, fields: layout ? ['currentMemo', 'lastDelta', 'quests', 'combatDefeatedUi'] : ['currentMemo', 'lastDelta'] });
    const records = history({ chatId: chat.chatId });
    if (tracker.scopeId !== chat.chatId || records.chatId !== chat.chatId) throw new Error('The Tracker display campaign changed.');
    let config = {};
    if (layout) {
        const campaign = read('campaign-config', { chatId: chat.chatId, fields: ['syspromptModules'] });
        if (campaign.scopeId !== chat.chatId) throw new Error('The Tracker display campaign changed.');
        config = { ...read('global-config', { fields: ['xpBarAtBottom', 'panelLayoutMode'] }).value, ...campaign.value };
    }
    return { chatId: chat.chatId, tracker: tracker.value, history: records, config };
}

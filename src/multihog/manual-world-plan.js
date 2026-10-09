import { ChatStateError } from '../chat-state/errors.js';
import { extractCurrentTimeStr, formatInWorldTime, parseInWorldTime }
    from '../../public/scripts/extensions/multihog/memo-processor.js';

export function validateManualWorldOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => key !== 'instruction')
        || (value.instruction !== undefined && typeof value.instruction !== 'string')
        || Buffer.byteLength(value.instruction || '', 'utf8') > 64 * 1024) {
        throw new ChatStateError('Only a bounded World Progression instruction is accepted.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { instruction: (value.instruction || '').trim() };
}

/** UI cannot supply time, transcript, lore, or revisions for a manual world report. */
export function composeManualWorldPlan(database, chatId, intent) {
    const tracker = database.prepare(`SELECT revision, payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId);
    const memo = tracker ? JSON.parse(tracker.payload).currentMemo : '';
    const time = extractCurrentTimeStr(String(memo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '');
    const minutes = parseInWorldTime(time);
    if (!time || !Number.isFinite(minutes) || minutes < 0) throw new ChatStateError(
        'World Progression requires a committed in-world time in the State Memo.', 'WORLD_TIME_REQUIRED', 409);
    return { ...intent, periodLabel: formatInWorldTime(minutes), trackerRevision: Number(tracker.revision) };
}

import { ChatStateError } from '../chat-state/errors.js';
import { extractDungeonMapSection, parseDungeonMapDocument } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { extractCurrentTimeStr, parseInWorldTime, replaceMemoCurrentTime } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { formatCampaignTime } from './campaign-time.js';

export function validateManualEvolutionOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['siteIds', 'instruction', 'lookback', 'advanceMinutes', 'historyGroupId'].includes(key))) {
        throw new ChatStateError('Invalid manual Map Evolution options.', 'INVALID_AGENT_OPTIONS', 400);
    }
    const { siteIds = null, instruction = '', lookback = null, advanceMinutes = 0, historyGroupId = null } = value;
    if ((siteIds !== null && (!Array.isArray(siteIds) || !siteIds.length || siteIds.length > 64
        || siteIds.some(id => typeof id !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id))
        || new Set(siteIds).size !== siteIds.length)) || typeof instruction !== 'string'
        || Buffer.byteLength(instruction) > 64 * 1024 || (lookback !== null
            && (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000))
        || !Number.isSafeInteger(advanceMinutes) || advanceMinutes < 0 || advanceMinutes > 52560000
        || (historyGroupId !== null && (typeof historyGroupId !== 'string'
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(historyGroupId)))) {
        throw new ChatStateError('Invalid manual Map Evolution targets or instruction.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { siteIds, instruction: instruction.trim(), lookback, advanceMinutes, historyGroupId };
}

/** Resolve only immutable scoped entry IDs. No filename or campaign prefix owns a map. */
export function composeManualEvolutionPlan(database, chatId, intent) {
    const config = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
    const mapped = database.prepare(`SELECT e.public_id, e.label, e.content FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ?`).all(scopeId)
        .filter(row => {
            const section = extractDungeonMapSection(row.content);
            return section && parseDungeonMapDocument(section, row.label).document;
        });
    const available = new Set(mapped.map(row => row.public_id));
    if (intent.siteIds?.some(id => !available.has(id))) {
        throw new ChatStateError('A requested map is missing or outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
    }
    const siteIds = intent.siteIds || [...available];
    if (!siteIds.length) throw new ChatStateError('This campaign has no mapped sites.', 'MAP_SITE_REQUIRED', 409);
    if (siteIds.length > 64) throw new ChatStateError('Select at most 64 mapped sites per pass.', 'MAP_SITE_LIMIT', 400);
    let timeAdvance = null;
    if (intent.advanceMinutes) {
        const tracker = database.prepare(`SELECT payload, revision FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId);
        const memo = String((tracker ? JSON.parse(tracker.payload).currentMemo : '') || '');
        const current = parseInWorldTime(extractCurrentTimeStr(memo.match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || ''));
        const next = current + intent.advanceMinutes;
        if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(next)) {
            throw new ChatStateError('Set a valid campaign time before simulating.', 'MAP_TIME_REQUIRED', 409);
        }
        const timeLabel = formatCampaignTime(database, chatId, next);
        timeAdvance = { expectedRevision: Number(tracker.revision), timeLabel,
            memo: replaceMemoCurrentTime(memo, timeLabel) };
    }
    return { ...intent, siteIds, scopeId, timeAdvance };
}

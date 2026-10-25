import { ChatStateError } from '../chat-state/errors.js';
import { extractCurrentTimeStr, parseInWorldTime }
    from '../../public/scripts/extensions/multihog/memo-processor.js';
import { composeWorldSourcePlan } from './world-source.js';
import { composeWorldSkeletonPlan } from './world-skeleton.js';
import { formatCampaignTime } from './campaign-time.js';

export function validateManualWorldOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['mode', 'instruction', 'count', 'lookback', 'append'].includes(key))
        || (value.mode !== undefined && !['report', 'consolidate', 'source', 'skeleton'].includes(value.mode))
        || (value.count !== undefined && ((value.mode || 'report') !== 'consolidate'
            || !Number.isSafeInteger(value.count) || value.count < 2 || value.count > 128))
        || (['consolidate', 'source', 'skeleton'].includes(value.mode) && Boolean(value.instruction))
        || (value.append !== undefined && (value.mode !== 'skeleton' || typeof value.append !== 'boolean'))
        || (value.lookback !== undefined && (value.mode !== 'source'
            || !Number.isSafeInteger(value.lookback) || value.lookback < 0 || value.lookback > 100))
        || (value.instruction !== undefined && typeof value.instruction !== 'string')
        || Buffer.byteLength(value.instruction || '', 'utf8') > 64 * 1024) {
        throw new ChatStateError('Only a bounded World Progression instruction is accepted.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return value.mode === 'skeleton' ? { mode: 'skeleton', append: value.append ?? false }
        : value.mode === 'source' ? { mode: 'source', lookback: value.lookback ?? 30 }
        : value.mode === 'consolidate' ? { mode: 'consolidate', count: value.count ?? 7 }
        : { mode: 'report', instruction: (value.instruction || '').trim() };
}

/** UI cannot supply time, transcript, lore, or revisions for a manual world report. */
export function composeManualWorldPlan(database, chatId, intent) {
    if (intent.mode === 'source') return composeWorldSourcePlan(database, chatId, intent);
    if (intent.mode === 'skeleton') return composeWorldSkeletonPlan(database, chatId, intent);
    if (intent.mode === 'consolidate') {
        const config = database.prepare(`SELECT payload FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
        const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
        const rows = database.prepare(`SELECT e.public_id FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
            WHERE s.scope_id = ? AND json_type(e.extra_json, '$.extensions.rpgWorldProgression') = 'object'
            AND json_type(e.extra_json, '$.extensions.rpgSkeleton') IS NOT 'true'
            AND json_type(e.extra_json, '$.extensions.rpgWorldProgression.consolidated') IS NOT 'true' ORDER BY e.id LIMIT ?`)
            .all(scopeId, intent.count);
        if (rows.length < 2) throw new ChatStateError('At least two raw scoped reports are required.', 'WORLD_CONSOLIDATION_TARGETS_REQUIRED', 409);
        const books = database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b
            JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY b.id`).all(scopeId);
        if (books.length > 64) throw new ChatStateError('World scope exceeds the inspected-book limit.', 'WORLD_PROGRESSION_CONTEXT_TOO_LARGE', 413);
        return { ...intent, ids: rows.map(row => row.public_id), scopeId,
            scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
            bookRevisions: Object.fromEntries(books.map(row => [row.name, Number(row.revision)])), bookIds: books.map(row => Number(row.id)) };
    }
    const tracker = database.prepare(`SELECT revision, payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId);
    const memo = tracker ? JSON.parse(tracker.payload).currentMemo : '';
    const time = extractCurrentTimeStr(String(memo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '');
    const minutes = parseInWorldTime(time);
    if (!time || !Number.isFinite(minutes) || minutes < 0) throw new ChatStateError(
        'World Progression requires a committed in-world time in the State Memo.', 'WORLD_TIME_REQUIRED', 409);
    return { ...intent, periodLabel: formatCampaignTime(database, chatId, minutes), trackerRevision: Number(tracker.revision) };
}

import { ChatStateError } from '../chat-state/errors.js';
import { extractDungeonMapSection, findLatestDungeonLocation, locationContainsSiteRoot,
    normalizeDungeonLabel, parseDungeonMapDocument } from '../../public/scripts/extensions/multihog/dungeon-reality.js';

export function validateManualUpdaterOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['siteId', 'instruction', 'lookback'].includes(key))) {
        throw new ChatStateError('Invalid manual Map Updater options.', 'INVALID_AGENT_OPTIONS', 400);
    }
    const { siteId = null, instruction = '', lookback = null } = value;
    if ((siteId !== null && (typeof siteId !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(siteId)))
        || typeof instruction !== 'string' || Buffer.byteLength(instruction) > 64 * 1024
        || (lookback !== null && (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 100))) {
        throw new ChatStateError('Invalid manual Map Updater target, instruction or lookback.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { siteId, instruction: instruction.trim(), lookback };
}

/** Resolve a footer or inspector selection once, into an immutable scoped map ID. */
export function composeManualUpdaterPlan(database, chatId, intent) {
    const config = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
    const location = intent.siteId ? '' : findLatestDungeonLocation(database.prepare(`SELECT payload_json FROM chat_messages
        WHERE chat_id = ? ORDER BY ordinal`).all(chatId).map(row => JSON.parse(row.payload_json)));
    const candidates = database.prepare(`SELECT e.public_id, e.label, e.content FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ?
        AND (? IS NULL OR e.public_id = ?)`).all(scopeId, intent.siteId, intent.siteId).flatMap(row => {
        const body = extractDungeonMapSection(row.content);
        const document = body && parseDungeonMapDocument(body, row.label).document;
        if (!document) return [];
        const root = document.site || row.label;
        return intent.siteId || (location && locationContainsSiteRoot(location, root)) ? [{ id: row.public_id, root }] : [];
    });
    candidates.sort((a, b) => normalizeDungeonLabel(b.root).length - normalizeDungeonLabel(a.root).length);
    if (!candidates.length) throw new ChatStateError(intent.siteId
        ? 'The requested map is missing or outside this campaign.' : 'The current narrator footer does not select a mapped site.',
    intent.siteId ? 'MAP_SCOPE_CONFLICT' : 'MAP_SITE_REQUIRED', 409);
    if (!intent.siteId && candidates.some((candidate, index) => index > 0
        && normalizeDungeonLabel(candidate.root) === normalizeDungeonLabel(candidates[0].root))) {
        throw new ChatStateError('More than one scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
    }
    return { ...intent, siteId: candidates[0].id, scopeId };
}

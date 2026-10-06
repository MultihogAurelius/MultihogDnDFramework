import { ChatStateError } from '../chat-state/errors.js';
import { extractDungeonMapSection, parseDungeonMapDocument } from '../../public/scripts/extensions/multihog/dungeon-reality.js';

export function validateManualEvolutionOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['siteIds', 'instruction', 'lookback'].includes(key))) {
        throw new ChatStateError('Invalid manual Map Evolution options.', 'INVALID_AGENT_OPTIONS', 400);
    }
    const { siteIds = null, instruction = '', lookback = null } = value;
    if ((siteIds !== null && (!Array.isArray(siteIds) || !siteIds.length || siteIds.length > 64
        || siteIds.some(id => typeof id !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id))
        || new Set(siteIds).size !== siteIds.length)) || typeof instruction !== 'string'
        || Buffer.byteLength(instruction) > 64 * 1024 || (lookback !== null
            && (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000))) {
        throw new ChatStateError('Invalid manual Map Evolution targets or instruction.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { siteIds, instruction: instruction.trim(), lookback };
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
    return { ...intent, siteIds, scopeId };
}

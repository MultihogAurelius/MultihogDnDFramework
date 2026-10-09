import { ChatStateError } from '../chat-state/errors.js';

const fields = ['site', 'entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description', 'attachTo', 'include'];
/** A manual creation intent contains guidance, never a map, transcript or provider request. */
export function validateManualArchitectOptions(value = {}) {
    const invalid = () => { throw new ChatStateError('Invalid manual Map Architect creation intent.', 'INVALID_AGENT_OPTIONS', 400); };
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !fields.includes(key))) invalid();
    for (const field of ['site', 'entrance', 'prompt', 'brief_description']) {
        if (typeof value[field] !== 'string' || !value[field].trim()) invalid();
    }
    if (!['DUNGEON', 'SETTLEMENT', 'INTERIOR'].includes(value.kind)
        || !['SMALL', 'MEDIUM', 'LARGE'].includes(value.scale)
        || !['NONE', 'LOW', 'MODERATE', 'HIGH', 'DEADLY'].includes(value.threat)
        || Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) invalid();
    if (value.attachTo !== undefined && (!value.attachTo || typeof value.attachTo !== 'object'
        || Array.isArray(value.attachTo) || Object.keys(value.attachTo).some(key => !['site', 'cell'].includes(key))
        || ['site', 'cell'].some(key => typeof value.attachTo[key] !== 'string' || !value.attachTo[key].trim()))) invalid();
    if (value.include !== undefined && (!Array.isArray(value.include) || value.include.length > 32
        || value.include.some(item => typeof item !== 'string' || !item.trim()))) invalid();
    return structuredClone(value);
}

export function composeManualArchitectPlan(database, chatId, intent) {
    const config = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
    const books = database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b
        JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY b.id`).all(scopeId);
    if (books.length > 64) throw new ChatStateError('Map Architect scope exceeds the book limit.', 'MAP_ARCHITECT_CONTEXT_TOO_LARGE', 413);
    return { args: intent, scopeId, bookIds: books.map(row => Number(row.id)),
        bookRevisions: Object.fromEntries(books.map(row => [row.name, Number(row.revision)])),
        scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
        trackerRevision: Number(database.prepare(`SELECT revision FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId)?.revision || 0) };
}

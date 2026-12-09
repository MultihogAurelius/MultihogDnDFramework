import { ChatStateError } from '../chat-state/errors.js';
import { snapshotArchitectCharacters } from './map-architect-character-references.js';

const fields = ['site', 'entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description', 'attachTo', 'include'];
const referenceFields = ['referenceBookIds', 'referenceCharacterIds', 'lookback', 'requireNew', 'locationKeys'];
/** A manual creation intent contains guidance, never a map, transcript or provider request. */
export function validateManualArchitectOptions(value = {}) {
    const invalid = () => { throw new ChatStateError('Invalid manual Map Architect creation intent.', 'INVALID_AGENT_OPTIONS', 400); };
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => ![...fields, ...referenceFields, 'mode', 'siteId', 'instruction'].includes(key))) invalid();
    const mode = value.mode === undefined ? 'create' : value.mode;
    if (!['create', 'infer', 'current'].includes(mode)
        || (value.requireNew !== undefined && typeof value.requireNew !== 'boolean')
        || (value.locationKeys !== undefined && (!Array.isArray(value.locationKeys) || value.locationKeys.length > 6
            || value.locationKeys.some(key => typeof key !== 'string' || !key.trim())))
        || (value.siteId !== undefined && (typeof value.siteId !== 'string' || !/^LOC:[1-9]\d*$/.test(value.siteId)))
        || (value.lookback !== undefined && (!Number.isSafeInteger(value.lookback) || value.lookback < 0 || value.lookback > 100))
        || (value.referenceBookIds !== undefined && (!Array.isArray(value.referenceBookIds) || value.referenceBookIds.length > 32
            || value.referenceBookIds.some(id => !Number.isSafeInteger(id) || id < 1)))
        || (value.referenceCharacterIds !== undefined && (!Array.isArray(value.referenceCharacterIds) || value.referenceCharacterIds.length > 32
            || value.referenceCharacterIds.some(id => typeof id !== 'string'
                || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))))) invalid();
    if (mode === 'infer' || mode === 'current') {
        const allowed = mode === 'current'
            ? ['mode', 'instruction', 'lookback', 'referenceBookIds', 'referenceCharacterIds']
            : ['mode', 'site', 'siteId', 'instruction', 'kind', ...referenceFields];
        if (Object.keys(value).some(key => !allowed.includes(key))
            || (mode === 'infer' && (!value.siteId || value.site !== undefined)
                && (typeof value.site !== 'string' || !value.site.trim()))
            || (value.instruction !== undefined && typeof value.instruction !== 'string')
            || (value.kind !== undefined && !['DUNGEON', 'SETTLEMENT', 'INTERIOR'].includes(value.kind))
            || Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) invalid();
        return structuredClone({ ...value, mode });
    }
    if (value.instruction !== undefined) invalid();
    for (const field of ['site', 'entrance', 'prompt', 'brief_description']) {
        if (field === 'site' && value.siteId && value.site === undefined) continue;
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

export function composeManualArchitectPlan(database, chatId, intent, directories) {
    const config = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
    const books = database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b
        JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY b.id`).all(scopeId);
    if (books.length > 64) throw new ChatStateError('Map Architect scope exceeds the book limit.', 'MAP_ARCHITECT_CONTEXT_TOO_LARGE', 413);
    const referenceBookIds = [...new Set(intent.referenceBookIds || [])].sort((a, b) => a - b);
    if (referenceBookIds.some(id => !books.some(book => Number(book.id) === id))) {
        throw new ChatStateError('A selected reference book is outside this campaign.', 'MAP_ARCHITECT_REFERENCE_CONFLICT', 409);
    }
    const target = intent.siteId ? database.prepare(`SELECT e.label FROM entries e JOIN scope_books s
        ON s.lorebook_id = e.lorebook_id WHERE e.public_id = ? AND s.scope_id = ?`).get(intent.siteId, scopeId) : null;
    if (intent.siteId && !target) throw new ChatStateError('The selected location is outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
    const site = target?.label || intent.site;
    if (intent.requireNew && database.prepare(`SELECT e.id FROM entries e JOIN scope_books s
        ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? AND e.normalized_label = ? LIMIT 1`)
        .get(scopeId, site.normalize('NFKC').trim().toLocaleLowerCase())) {
        throw new ChatStateError('A location with this name already exists. Use its Map action instead.', 'MAP_ARCHITECT_LOCATION_EXISTS', 409);
    }
    return { args: { ...intent, ...(target ? { site: target.label } : {}), referenceBookIds },
        characterReferences: snapshotArchitectCharacters(database, directories, intent.referenceCharacterIds),
        scopeId, bookIds: books.map(row => Number(row.id)),
        bookRevisions: Object.fromEntries(books.map(row => [row.name, Number(row.revision)])),
        scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
        trackerRevision: Number(database.prepare(`SELECT revision FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId)?.revision || 0) };
}

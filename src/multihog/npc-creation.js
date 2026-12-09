import { MultihogStateError } from './errors.js';
import { normalizeFieldsInput } from '../lorebooks/entity-fields.js';

export function resolveCampaignNpcTarget(database, chatId) {
    const config = database.prepare(`SELECT payload FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const parsed = JSON.parse(config?.payload || '{}');
    const scopeId = String(parsed.lorebookScopeId || chatId);
    const existingByCategory = database.prepare(`SELECT b.id FROM lorebooks b
        JOIN scope_books s ON s.lorebook_id = b.id
        JOIN entries e ON e.lorebook_id = b.id
        WHERE s.scope_id = ? AND e.category = 'NPC'
        ORDER BY b.id ASC LIMIT 1`).get(scopeId);
    if (existingByCategory) return { bookId: Number(existingByCategory.id) };
    const scopedBooks = database.prepare(`SELECT b.id, b.name FROM lorebooks b
        JOIN scope_books s ON s.lorebook_id = b.id
        WHERE s.scope_id = ? ORDER BY b.id ASC`).all(scopeId);
    const existingByName = scopedBooks.find(book => /(?:^|_)npcs(?:\s*\(\d+\))?$/i.test(String(book.name || '').trim()));
    if (existingByName) return { bookId: Number(existingByName.id) };
    const rawPrefix = String(parsed.routerCampaignPrefix || '').trim();
    const prefix = rawPrefix && !/[\\/\x00-\x1f]/.test(rawPrefix) ? rawPrefix.slice(0, 180) : '';
    const preferred = prefix ? `${prefix}_NPCs` : 'NPCs';
    for (let index = 1; ; index++) {
        const candidate = index === 1 ? preferred : `${preferred} (${index})`;
        if (!database.prepare('SELECT 1 FROM lorebooks WHERE name = ? COLLATE NOCASE').get(candidate)) {
            return { newBookName: candidate };
        }
    }
}

export function inspectNpcDestination(database, chatId, { bookId, newBookName } = {}) {
    const config = database.prepare(`SELECT revision, payload FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String(JSON.parse(config?.payload || '{}').lorebookScopeId || chatId);
    let book;
    if (bookId !== null && bookId !== undefined) {
        book = database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id
            WHERE b.id = ? AND s.scope_id = ?`).get(bookId, scopeId);
        if (!book) throw new MultihogStateError('The destination book is not in this campaign.', 'NPC_BOOK_UNAVAILABLE', 404);
        if (database.prepare('SELECT count(*) AS n FROM scope_books WHERE lorebook_id = ?').get(book.id).n !== 1) {
            throw new MultihogStateError('Shared books cannot receive private campaign NPCs.', 'NPC_BOOK_SHARED', 409);
        }
    } else if (typeof newBookName !== 'string' || !newBookName.trim() || newBookName.length > 200
        || /[\\/\x00-\x1f]/.test(newBookName)) {
        throw new MultihogStateError('An inspected book ID or an explicit new book name is required.', 'NPC_BOOK_REQUIRED', 400);
    } else if (database.prepare('SELECT 1 FROM lorebooks WHERE name = ? COLLATE NOCASE').get(newBookName.trim())) {
        throw new MultihogStateError('The proposed book already exists. Reopen the creator.', 'REVISION_CONFLICT', 409);
    }
    const tracker = database.prepare(`SELECT revision FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'tracker'`).get(chatId);
    const global = database.prepare(`SELECT revision FROM multihog_components WHERE scope_type = 'global'
        AND scope_id = 'current' AND component_name = 'global-config'`).get();
    return { scopeId, scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
        campaignRevision: Number(config?.revision || 0), trackerRevision: Number(tracker?.revision || 0), globalRevision: Number(global?.revision || 0),
        book: book ? { id: Number(book.id), name: book.name, revision: Number(book.revision) } : { id: null, name: newBookName.trim(), revision: 0 } };
}

export function validateNpcDraft(draft) {
    let fields = [];
    if (draft?.fields !== undefined) {
        try { fields = normalizeFieldsInput(draft.fields); }
        catch { throw new MultihogStateError('NPC fields must be valid non-empty key/value pairs.', 'INVALID_NPC_DRAFT', 400); }
    }
    const content = typeof draft?.content === 'string' ? draft.content.trim() : '';
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)
        || Object.keys(draft).some(key => !['name', 'content', 'fields', 'keywords'].includes(key))
        || typeof draft.name !== 'string' || !draft.name.trim() || draft.name.length > 200 || /[\x00-\x1f]/.test(draft.name)
        || typeof draft.content !== 'string' || (!content && !fields.length) || draft.content.length > 64_000
        || !Array.isArray(draft.keywords) || draft.keywords.length > 32
        || draft.keywords.some(key => typeof key !== 'string' || !key.trim() || key.length > 200 || /[\x00-\x1f]/.test(key))) {
        throw new MultihogStateError('A bounded NPC name, body and keyword list are required.', 'INVALID_NPC_DRAFT', 400);
    }
    return { name: draft.name.trim(), ...(fields.length ? { fields } : {}), content, keywords: [...new Set(draft.keywords.map(key => key.trim()))] };
}

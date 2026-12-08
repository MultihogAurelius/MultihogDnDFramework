import { MultihogStateError } from './errors.js';
import { hasStoredMap } from '../lorebooks/map-store.js';

const invalid = (message, code = 'INVALID_LORE_ENTRY_INTENT', status = 400) => {
    throw new MultihogStateError(message, code, status);
};

export function validateLoreEntryIntent(input) {
    const allowed = ['chatId', 'scopeId', 'entryId', 'bookId', 'expectedBookRevision', 'expectedEntryRevision',
        'expectedScopeRevision', 'mutationId', 'action', 'fields'];
    if (!input || Object.keys(input).some(key => !allowed.includes(key))) invalid('Only an inspected entry intent is accepted.');
    if (typeof input.chatId !== 'string' || !input.chatId || typeof input.scopeId !== 'string' || !input.scopeId
        || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(String(input.entryId || ''))
        || !['bookId', 'expectedBookRevision', 'expectedEntryRevision'].every(key => Number.isSafeInteger(input[key]) && input[key] > 0)
        || !Number.isSafeInteger(input.expectedScopeRevision) || input.expectedScopeRevision < 0
        || typeof input.mutationId !== 'string' || !input.mutationId || input.mutationId.length > 200) {
        invalid('Captured entry, book and scope revisions are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    if (!['edit', 'delete'].includes(input.action)) invalid('Unknown lore entry action.');
    if (input.action === 'delete') {
        if (input.fields !== undefined) invalid('Deletion does not accept replacement entry fields.');
        return input;
    }
    const fields = input.fields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length || !Object.values(fields).some(value => value !== undefined)
        || Object.keys(fields).some(key => !['label', 'keys', 'content', 'entityFields'].includes(key))) invalid('Supply only editable entry fields.');
    if (fields.label !== undefined && (typeof fields.label !== 'string' || !fields.label.trim() || fields.label.length > 512)) invalid('A nonempty label of at most 512 characters is required.');
    if (fields.keys !== undefined && (!Array.isArray(fields.keys) || fields.keys.length > 6
        || fields.keys.some(key => typeof key !== 'string' || !key.trim() || key.length > 256))) invalid('Supply up to six nonempty bounded keywords.');
    if (fields.content !== undefined && (typeof fields.content !== 'string' || Buffer.byteLength(fields.content, 'utf8') > 1024 * 1024)) invalid('Entry content must be text of at most 1 MB.');
    if (fields.entityFields !== undefined && (fields.entityFields === null || typeof fields.entityFields !== 'object')) invalid('Supply valid structured entity fields.');
    return { ...input, fields: { ...fields,
        ...(fields.label !== undefined ? { label: fields.label.trim() } : {}),
        ...(fields.keys !== undefined ? { keys: [...new Set(fields.keys.map(key => key.trim()))] } : {}),
    } };
}

/** Called only inside the owning unified write transaction; the browser never supplies scope state. */
export function applyLoreEntryIntent(repository, lore, input) {
    return lore.withTransaction(repository.database, view => applyInspectedEntry(repository, view, input));
}

function applyInspectedEntry(repository, lore, input) {
    const { chatId, scopeId, entryId, bookId, expectedEntryRevision, expectedBookRevision, expectedScopeRevision,
        action, fields, mutationId } = input;
    const database = repository.database;
    const config = repository.getStoredComponent('campaign', chatId, 'campaign-config');
    if ((config.value.lorebookScopeId || chatId) !== scopeId) invalid('The campaign lore scope changed.', 'REVISION_CONFLICT', 409);
    const row = database.prepare(`SELECT e.id AS row_id, e.category, e.content, e.label, e.revision, b.id AS book_id, b.revision AS book_revision, b.name AS book
        FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
        WHERE e.public_id = ? AND s.scope_id = ?`).get(entryId, scopeId);
    if (!row || Number(row.book_id) !== bookId) invalid('The inspected entry is no longer in this scoped book.', 'ENTRY_SCOPE_CONFLICT', 409);
    const scope = lore.getScopeState(scopeId);
    if (Number(row.revision) !== expectedEntryRevision || Number(row.book_revision) !== expectedBookRevision
        || scope.revision !== expectedScopeRevision) invalid('Lore changed after inspection. Reload the entry.', 'REVISION_CONFLICT', 409);
    if (database.prepare('SELECT count(*) n FROM scope_books WHERE lorebook_id = ?').get(bookId).n !== 1) {
        invalid('Shared lorebooks cannot be edited as private campaign records.', 'ENTRY_BOOK_SHARED', 409);
    }
    const map = hasStoredMap(database, row.row_id);
    if (map && (action === 'delete' || (fields.label !== undefined && fields.label !== row.label))) {
        invalid('Remove the private map before deleting or renaming its location.', 'MAP_DETACH_REQUIRED', 409);
    }
    if (action === 'edit' && fields.content !== undefined && row.category === 'LOC' && /\[\/?MAP\]/i.test(fields.content)) {
        invalid('Edit private map data through the Map Inspector.', 'MAP_EDITOR_REQUIRED', 409);
    }
    const operations = [];
    let scopeState;
    if (action === 'delete') {
        operations.push({ op: 'delete', id: entryId });
        const next = structuredClone(scope.value);
        for (const key of ['activeRouterKeys', 'activeWorldKeys', 'pinnedRouterKeys', 'keywordActivatedKeys']) {
            if (Array.isArray(next[key])) next[key] = next[key].filter(id => id !== entryId);
        }
        if (JSON.stringify(next) !== JSON.stringify(scope.value)) scopeState = next;
    } else {
        if (fields.content !== undefined) operations.push({ op: 'replace', id: entryId, content: fields.content });
        if (fields.entityFields !== undefined) operations.push({ op: 'setFields', id: entryId, fields: fields.entityFields });
        if (fields.label !== undefined || fields.keys !== undefined) operations.push({ op: 'patch', id: entryId,
            ...(fields.label !== undefined ? { label: fields.label } : {}), ...(fields.keys !== undefined ? { keys: fields.keys } : {}) });
    }
    const result = lore.commitEntries({ scopeId, chatId,
        mutationId: `entry-intent:${mutationId}`, operations, expectedScopeRevision,
        expectedBookRevisions: { [row.book]: expectedBookRevision }, ...(scopeState ? { scopeState } : {}),
    });
    return { ok: true, chatId, scopeId, entryId, action, mutationId, affectedIds: result.affectedIds,
        scopeRevision: result.scopeState.revision, bookId, bookRevision: lore.getBookRevision(row.book),
        undoAvailable: result.undoAvailable, projection: 'dirty' };
}

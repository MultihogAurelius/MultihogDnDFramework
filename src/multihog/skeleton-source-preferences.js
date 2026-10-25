import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';

export const SKELETON_SOURCE_FIELDS = Object.freeze({ useExisting: 'worldProgressionSkeletonUseExisting',
    useLorebooks: 'worldProgressionSkeletonUseLorebooks', lorebookOnly: 'worldProgressionSkeletonLorebookOnly',
    bookIds: 'worldProgressionSkeletonLorebookFilter' });
const fail = (message, code = 'INVALID_SKELETON_SOURCE_INTENT', status = 400) => { throw new MultihogStateError(message, code, status); };
const bookId = value => Number.isSafeInteger(value) && value > 0;
export function scopedSkeletonSourceBooks(database, scopeId) {
    return database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id
        WHERE s.scope_id = ? AND EXISTS (SELECT 1 FROM entries e WHERE e.lorebook_id = b.id
            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') != 'true') ORDER BY b.id`).all(scopeId)
        .map(row => ({ id: Number(row.id), name: row.name, revision: Number(row.revision) }));
}
export function inspectSkeletonSources(repository, { chatId } = {}) {
    const db = repository.database, own = !db.isTransaction;
    if (own) db.exec('BEGIN');
    try {
        const chat = db.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(String(chatId || ''));
        if (!chat) fail('An existing campaign is required.', 'CHAT_NOT_FOUND', 404);
        const config = repository.getStoredComponent('campaign', chatId, 'campaign-config');
        const map = repository.getStoredComponent('campaign', chatId, 'map');
        const scopeId = config.value.lorebookScopeId || chatId, books = scopedSkeletonSourceBooks(db, scopeId);
        if (books.length > 64) fail('Skeleton source scope exceeds 64 books.', 'WORLD_SKELETON_CONTEXT_TOO_LARGE', 413);
        const stored = map.value[SKELETON_SOURCE_FIELDS.bookIds] ?? [], members = new Set(books.map(book => book.id));
        const selectedBookIds = Array.isArray(stored) ? stored.filter(bookId) : [];
        const snapshot = { chatId, scopeId, configRevision: config.revision, mapRevision: map.revision,
            chatRevision: Number(chat.revision), scopeRevision: Number(db.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
            books, selectedBookIds,
            selectionValid: Array.isArray(stored) && stored.every(id => bookId(id) && members.has(id)) && new Set(stored).size === stored.length,
            policy: { useExisting: map.value[SKELETON_SOURCE_FIELDS.useExisting] ?? true,
                useLorebooks: map.value[SKELETON_SOURCE_FIELDS.useLorebooks] ?? false,
                lorebookOnly: map.value[SKELETON_SOURCE_FIELDS.lorebookOnly] ?? false } };
        const token = crypto.createHash('sha256').update(JSON.stringify({ ...snapshot, stored })).digest('hex');
        if (own) db.exec('COMMIT');
        return { ...snapshot, token };
    } catch (error) { if (own) db.exec('ROLLBACK'); throw error; }
}
export function validateSkeletonSourceIntent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !['chatId', 'scopeId', 'mapRevision', 'configRevision', 'inspectionToken', 'mutationId', 'operations'].includes(key))) fail('Only scoped Skeleton source intents are accepted.');
    if (typeof input.chatId !== 'string' || !input.chatId || typeof input.scopeId !== 'string' || !input.scopeId
        || !['mapRevision', 'configRevision'].every(key => Number.isSafeInteger(input[key]) && input[key] >= 0)
        || !/^[a-f0-9]{64}$/.test(input.inspectionToken || '') || typeof input.mutationId !== 'string' || !input.mutationId || input.mutationId.length > 128) {
        fail('An inspected campaign, scope, revisions and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    if (!Array.isArray(input.operations) || !input.operations.length || input.operations.length > 4) fail('Supply one to four source operations.');
    const targets = new Set();
    for (const operation of input.operations) {
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) fail('Invalid source operation.');
        if (operation.type === 'select') {
            if (Object.keys(operation).some(key => !['type', 'bookIds'].includes(key)) || !Array.isArray(operation.bookIds) || operation.bookIds.length > 64
                || operation.bookIds.some(id => !bookId(id)) || new Set(operation.bookIds).size !== operation.bookIds.length) fail('Select distinct immutable book IDs.');
        } else if (operation.type === 'policy') {
            if (Object.keys(operation).some(key => !['type', 'key', 'value'].includes(key))
                || !['useExisting', 'useLorebooks', 'lorebookOnly'].includes(operation.key) || typeof operation.value !== 'boolean') fail('Invalid Skeleton source policy.');
        } else fail('Unknown Skeleton source operation.');
        const target = operation.type === 'select' ? 'bookIds' : operation.key;
        if (targets.has(target)) fail('Duplicate source operation.'); targets.add(target);
    }
    return structuredClone(input);
}
export function prepareSkeletonSourceIntent(repository, input) {
    const view = inspectSkeletonSources(repository, { chatId: input.chatId });
    if (view.scopeId !== input.scopeId || view.token !== input.inspectionToken || view.mapRevision !== input.mapRevision || view.configRevision !== input.configRevision) {
        fail('Skeleton sources changed. Reload before editing.', 'REVISION_CONFLICT', 409);
    }
    const ids = new Set(view.books.map(book => book.id));
    const policy = { ...view.policy };
    for (const operation of input.operations) if (operation.type === 'policy') policy[operation.key] = operation.value;
    if (!policy.useLorebooks && policy.lorebookOnly && input.operations.some(operation => operation.type === 'policy' && operation.key === 'lorebookOnly' && operation.value)) {
        fail('Enable lorebook sources before enabling lorebook-only mode.', 'WORLD_SKELETON_SOURCE_REQUIRED', 409);
    }
    const operations = input.operations.map(operation => {
        if (operation.type === 'select') {
            if (operation.bookIds.some(id => !ids.has(id))) fail('A source book is missing, seed-only or outside this campaign.', 'WORLD_SKELETON_SOURCE_CONFLICT', 409);
            return { type: 'set', path: SKELETON_SOURCE_FIELDS.bookIds, value: operation.bookIds };
        }
        return { type: 'set', path: SKELETON_SOURCE_FIELDS[operation.key], value: operation.value };
    });
    if (input.operations.some(operation => operation.type === 'policy' && operation.key === 'useLorebooks' && !operation.value)) {
        operations.push({ type: 'set', path: SKELETON_SOURCE_FIELDS.lorebookOnly, value: false });
    }
    return { component: 'map', expectedRevision: view.mapRevision, operations };
}

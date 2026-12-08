import { patchEntryFields, readEntryFields, roleForExtra, writeEntryFields } from './entity-fields.js';
import { readStoredMap, writeStoredMap } from './map-store.js';

export function normalizeEntryText(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase();
}

/**
 * Capture one entry row together with its relational children (keywords,
 * structured entity fields, tree parent reference, and stored map). Shared by
 * lore history, variant effects, and branch cloning so no snapshot path can
 * forget a child or parent relation.
 */
export function snapshotEntryRow(database, row, bookName = '') {
    if (!row) return null;
    const book = bookName || database.prepare('SELECT name FROM lorebooks WHERE id = ?').get(row.lorebook_id)?.name || '';
    const keywords = database.prepare(`SELECT kind, ordinal, value, normalized_value AS normalizedValue
        FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal`).all(row.id);
    const parentId = row.parent_id == null ? null : Number(row.parent_id);
    const parentPublicId = parentId == null
        ? null
        : database.prepare('SELECT public_id FROM entries WHERE id = ?').get(parentId)?.public_id || null;
    return {
        id: Number(row.id),
        publicId: row.public_id,
        idPrefix: row.id_prefix,
        book,
        uid: Number(row.uid),
        category: row.category,
        role: row.role || 'lore',
        label: row.label,
        parentId,
        parentPublicId,
        content: row.content,
        extraJson: row.extra_json,
        revision: Number(row.revision),
        createdAt: Number(row.created_at),
        keywords,
        fields: readEntryFields(database, row.id),
        map: readStoredMap(database, row.id),
    };
}

export function readEntrySnapshot(database, publicId) {
    const row = database.prepare(`SELECT e.*, b.name AS book FROM entries e
        JOIN lorebooks b ON b.id = e.lorebook_id WHERE e.public_id = ? COLLATE NOCASE`).get(publicId);
    return row ? snapshotEntryRow(database, row, row.book) : null;
}

/** Restore an entry row and all relational children inside the caller's transaction. */
export function restoreEntrySnapshot(database, { bookId, snapshot, revision, createdAt, updatedAt }) {
    let parentId = snapshot.parentId == null ? null : Number(snapshot.parentId);
    if (snapshot.parentPublicId) {
        const parentRow = database.prepare('SELECT id FROM entries WHERE public_id = ? COLLATE NOCASE')
            .get(snapshot.parentPublicId);
        if (parentRow) parentId = Number(parentRow.id);
    }
    let extra = {};
    try { extra = JSON.parse(snapshot.extraJson || '{}'); } catch { extra = {}; }
    const role = snapshot.role || roleForExtra(extra);
    database.prepare(`INSERT INTO entries(id, public_id, id_prefix, lorebook_id, uid, category, role,
        label, normalized_label, parent_id, content, search_keywords, search_fields, extra_json, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?)`)
        .run(
            snapshot.id,
            snapshot.publicId,
            snapshot.idPrefix,
            bookId,
            snapshot.uid,
            snapshot.category,
            role,
            snapshot.label,
            normalizeEntryText(snapshot.label),
            parentId,
            snapshot.content || '',
            snapshot.extraJson || '{}',
            revision,
            createdAt,
            updatedAt,
        );
    const insertKeyword = database.prepare(`INSERT INTO entry_keywords(
        entry_id, kind, ordinal, value, normalized_value) VALUES (?, ?, ?, ?, ?)`);
    for (const keyword of snapshot.keywords || []) {
        insertKeyword.run(
            snapshot.id,
            keyword.kind,
            keyword.ordinal,
            keyword.value,
            keyword.normalizedValue || normalizeEntryText(keyword.value),
        );
    }
    if (Array.isArray(snapshot.fields) && snapshot.fields.length) {
        writeEntryFields(database, snapshot.id, snapshot.fields);
    }
    if (snapshot.map) {
        let hostEntryId = snapshot.map.hostEntryId ?? null;
        if (snapshot.map.hostEntryPublicId) {
            const hostRow = database.prepare('SELECT id FROM entries WHERE public_id = ? COLLATE NOCASE')
                .get(snapshot.map.hostEntryPublicId);
            if (hostRow) hostEntryId = Number(hostRow.id);
        }
        writeStoredMap(database, snapshot.id, snapshot.map.document, snapshot.map.operationIds, {
            hostEntryId,
            hostAreaId: snapshot.map.hostAreaId || null,
        });
    }
}

export { patchEntryFields, readEntryFields, writeEntryFields };

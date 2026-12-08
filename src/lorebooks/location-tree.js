/**
 * Normalized tree operations for Location entries (`entries.parent_id`) and
 * relational map hosting (`map_sites.host_entry_id`). All functions run on the
 * caller's database handle inside the owning transaction and never open one.
 */

import { normalizeEntryText } from './entry-snapshot.js';

export const LOCATION_PATH_SEPARATOR = ' :: ';

export function splitLocationSegments(text) {
    return String(text || '').split(/\s*::\s*/).map(part => part.trim()).filter(Boolean);
}

export function joinLocationSegments(segments) {
    return (segments || []).map(part => String(part || '').trim()).filter(Boolean).join(LOCATION_PATH_SEPARATOR);
}

export function leafLocationName(text) {
    const segments = splitLocationSegments(text);
    return segments.length ? segments.at(-1) : String(text || '').trim();
}

export function parentPublicIdForRow(database, row) {
    if (!row?.parent_id) return null;
    return database.prepare('SELECT public_id FROM entries WHERE id = ?').get(Number(row.parent_id))?.public_id || null;
}

/**
 * Derive the human-readable breadcrumb path for any entry row by walking
 * `parent_id` upward and inserting any hosted gateway cell name between parent
 * and child. Non-LOC entries simply return their label.
 */
export function buildLocationPath(database, entryRowOrId) {
    let current = typeof entryRowOrId === 'object' && entryRowOrId !== null
        ? entryRowOrId
        : database.prepare('SELECT id, category, label, parent_id FROM entries WHERE id = ?').get(Number(entryRowOrId));
    if (!current) return '';
    if (String(current.category) !== 'LOC' || current.parent_id == null) {
        return String(current.label || '');
    }
    const readParent = database.prepare('SELECT id, category, label, parent_id FROM entries WHERE id = ?');
    const readHosting = database.prepare('SELECT host_entry_id, host_area_id FROM map_sites WHERE entry_id = ?');
    const readArea = database.prepare('SELECT name FROM map_areas WHERE entry_id = ? AND area_id = ?');
    const segments = [];
    const seen = new Set();
    while (current) {
        const id = Number(current.id);
        if (seen.has(id)) break;
        seen.add(id);
        const leaf = String(current.label || '').trim();
        if (current.parent_id == null) {
            if (leaf) segments.unshift(leaf);
            break;
        }
        const parentId = Number(current.parent_id);
        const hosting = readHosting.get(id);
        const areaName = hosting && Number(hosting.host_entry_id) === parentId && hosting.host_area_id
            ? String(readArea.get(parentId, hosting.host_area_id)?.name || '').trim()
            : '';
        if (leaf) segments.unshift(leaf);
        if (areaName) segments.unshift(areaName);
        current = readParent.get(parentId);
    }
    return joinLocationSegments(segments);
}

/** Numeric row IDs for `rootRowId` and all `parent_id` descendants across all books. */
export function descendantEntryRowIds(database, rootRowId) {
    const id = Number(rootRowId);
    if (!Number.isSafeInteger(id)) return new Set();
    return new Set(database.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT ?
        UNION ALL
        SELECT e.id FROM entries e JOIN tree t ON e.parent_id = t.id
    ) SELECT id FROM tree`).all(id).map(row => Number(row.id)));
}

/**
 * Validate `parentId` (numeric row ID or compact `LOC:...` public ID) and
 * resolve it to the canonical integer `entries.id`. Rejects non-LOC entries,
 * non-LOC parents, cycles, and parents outside the shared scope.
 */
export function validateParentAssignment(database, { entryId = null, bookId, category, parentId, scopeId = '' }) {
    if (parentId === null || parentId === undefined || parentId === '') return null;
    if (String(category) !== 'LOC') {
        throw new TypeError('Only Location entries can have a parent location.');
    }
    const parent = Number.isInteger(parentId)
        ? database.prepare('SELECT id, public_id, lorebook_id, category, parent_id FROM entries WHERE id = ?').get(parentId)
        : database.prepare('SELECT id, public_id, lorebook_id, category, parent_id FROM entries WHERE public_id = ? COLLATE NOCASE')
            .get(String(parentId).trim());
    if (!parent) throw new TypeError(`Parent location "${parentId}" does not exist.`);
    if (String(parent.category) !== 'LOC') {
        throw new TypeError(`Parent entry ${parent.public_id} must be a Location.`);
    }
    const parentRowId = Number(parent.id);
    const selfRowId = entryId == null ? null : Number(entryId);
    if (selfRowId != null && parentRowId === selfRowId) {
        throw new TypeError('A Location cannot be its own parent.');
    }
    if (selfRowId != null) {
        const cycle = database.prepare(`WITH RECURSIVE anc(id) AS (
            SELECT ?
            UNION ALL
            SELECT e.parent_id FROM entries e JOIN anc ON e.id = anc.id WHERE e.parent_id IS NOT NULL
        ) SELECT 1 FROM anc WHERE anc.id = ? LIMIT 1`).get(parentRowId, selfRowId);
        if (cycle) throw new TypeError('Location parent hierarchy cannot contain a cycle.');
    }
    if (Number(parent.lorebook_id) !== Number(bookId)) {
        const shared = scopeId
            ? database.prepare('SELECT 1 FROM scope_books WHERE scope_id = ? AND lorebook_id = ?').get(String(scopeId), Number(parent.lorebook_id))
            : database.prepare(`SELECT 1 FROM scope_books a JOIN scope_books b ON a.scope_id = b.scope_id
                WHERE a.lorebook_id = ? AND b.lorebook_id = ? LIMIT 1`).get(Number(bookId), Number(parent.lorebook_id));
        if (!shared) {
            throw new TypeError(`Parent location ${parent.public_id} is outside this lore scope.`);
        }
    }
    return parentRowId;
}

/**
 * Legacy/import boundary helper: given a breadcrumb string like `Cellar :: Alcove`,
 * find an existing `LOC` parent matching its prefix within `bookId` or `scopeId`
 * and return `{ parentRowId, parentPublicId, leafLabel }` so imported trees become relational.
 */
export function resolveImportedLocationParent(database, { bookId, scopeId = '', label, category }) {
    if (String(category) !== 'LOC') return null;
    const segments = splitLocationSegments(label);
    if (segments.length < 2) return null;
    const bookIds = new Set([Number(bookId)]);
    if (scopeId) {
        for (const row of database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ?').all(String(scopeId))) {
            bookIds.add(Number(row.lorebook_id));
        }
    } else {
        for (const row of database.prepare(`SELECT DISTINCT b.lorebook_id FROM scope_books a
            JOIN scope_books b ON a.scope_id = b.scope_id WHERE a.lorebook_id = ?`).all(Number(bookId))) {
            bookIds.add(Number(row.lorebook_id));
        }
    }
    const marks = [...bookIds].map(() => '?').join(',');
    const candidates = database.prepare(`SELECT id, public_id, category, label, parent_id FROM entries
        WHERE lorebook_id IN (${marks}) AND category = 'LOC' ORDER BY id`).all(...bookIds);
    const byPath = new Map();
    for (const row of candidates) {
        const pathKey = normalizeEntryText(buildLocationPath(database, row));
        if (!byPath.has(pathKey)) byPath.set(pathKey, row);
    }
    for (let split = segments.length - 1; split >= 1; split--) {
        const prefixKey = normalizeEntryText(joinLocationSegments(segments.slice(0, split)));
        const parent = byPath.get(prefixKey);
        if (parent) {
            return {
                parentRowId: Number(parent.id),
                parentPublicId: parent.public_id,
                leafLabel: joinLocationSegments(segments.slice(split)),
            };
        }
    }
    return null;
}

/** Sort snapshots topologically so parent rows insert before child rows. */
export function orderSnapshotsForRestore(snapshots, { childrenFirst = false } = {}) {
    const items = (snapshots || []).filter(Boolean);
    const byPublicId = new Map(items.map(item => [String(item.publicId || '').toLowerCase(), item]));
    const depthOf = (item, seen = new Set()) => {
        const key = String(item.publicId || '').toLowerCase();
        if (!key || seen.has(key)) return 0;
        seen.add(key);
        const parentKey = String(item.parentPublicId || '').toLowerCase();
        const parent = parentKey ? byPublicId.get(parentKey) : null;
        return parent ? 1 + depthOf(parent, seen) : 0;
    };
    return [...items].sort((left, right) => {
        const diff = depthOf(left) - depthOf(right);
        return childrenFirst ? -diff : diff;
    });
}

/**
 * Relational storage for structured lorebook entity fields (`[CORE]` replacement).
 *
 * Each entity (`entries.id`) owns zero or more ordered key/value rows in
 * `entry_fields`. Prompt renderers read these rows directly; `entries.content`
 * remains strictly for narrative chronicle text.
 */

const CORE_BLOCK_PATTERN = /\[CORE\]([\s\S]*?)\[\/CORE\]/i;
const LABELED_LINE_PATTERN = /^([A-Za-z][A-Za-z0-9 \/&()'_-]{0,60}?)\s*:\s*(.*)$/;

/** Tables included in recovery backups and durable mutation snapshots. */
export const ENTITY_FIELDS_TABLES = Object.freeze(['entry_fields']);

export const ENTRY_ROLES = Object.freeze(['lore', 'skeleton', 'world_report', 'scene_archive']);

export function ensureEntityFieldsSchema(database) {
    database.exec(`
        CREATE TABLE IF NOT EXISTS entry_fields (
            entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
            key TEXT NOT NULL CHECK (length(trim(key)) > 0),
            value TEXT NOT NULL,
            PRIMARY KEY (entry_id, ordinal),
            UNIQUE (entry_id, key COLLATE NOCASE)
        ) STRICT;
    `);
    const entryColumns = new Set(database.prepare('PRAGMA table_info(entries)').all().map(column => column.name));
    if (!entryColumns.has('search_fields')) {
        database.exec("ALTER TABLE entries ADD COLUMN search_fields TEXT NOT NULL DEFAULT ''");
    }
    if (!entryColumns.has('role')) {
        database.exec("ALTER TABLE entries ADD COLUMN role TEXT NOT NULL DEFAULT 'lore' CHECK (role IN ('lore', 'skeleton', 'world_report', 'scene_archive'))");
    }
    database.exec(`
        CREATE INDEX IF NOT EXISTS entries_role ON entries(lorebook_id, role);
        CREATE TRIGGER IF NOT EXISTS entry_fields_insert AFTER INSERT ON entry_fields BEGIN
            UPDATE entries SET search_fields = coalesce((
                SELECT group_concat(key || ': ' || value, char(10)) FROM (
                    SELECT key, value FROM entry_fields WHERE entry_id = new.entry_id ORDER BY ordinal
                )
            ), '') WHERE id = new.entry_id;
        END;
        CREATE TRIGGER IF NOT EXISTS entry_fields_delete AFTER DELETE ON entry_fields BEGIN
            UPDATE entries SET search_fields = coalesce((
                SELECT group_concat(key || ': ' || value, char(10)) FROM (
                    SELECT key, value FROM entry_fields WHERE entry_id = old.entry_id ORDER BY ordinal
                )
            ), '') WHERE id = old.entry_id;
        END;
        CREATE TRIGGER IF NOT EXISTS entry_fields_update AFTER UPDATE ON entry_fields BEGIN
            UPDATE entries SET search_fields = coalesce((
                SELECT group_concat(key || ': ' || value, char(10)) FROM (
                    SELECT key, value FROM entry_fields WHERE entry_id = old.entry_id ORDER BY ordinal
                )
            ), '') WHERE id = old.entry_id;
            UPDATE entries SET search_fields = coalesce((
                SELECT group_concat(key || ': ' || value, char(10)) FROM (
                    SELECT key, value FROM entry_fields WHERE entry_id = new.entry_id ORDER BY ordinal
                )
            ), '') WHERE id = new.entry_id;
        END;
    `);
    // Upgrade entry_fts cleanly when `search_fields` is not yet part of the FTS columns.
    const ftsSql = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'entry_fts'").get()?.sql || '';
    if (!ftsSql.includes('search_fields')) {
        database.exec(`
            DROP TRIGGER IF EXISTS entries_fts_insert;
            DROP TRIGGER IF EXISTS entries_fts_delete;
            DROP TRIGGER IF EXISTS entries_fts_update;
            DROP TABLE IF EXISTS entry_fts;
            CREATE VIRTUAL TABLE entry_fts USING fts5(
                public_id,
                label,
                content,
                search_keywords,
                search_fields,
                content=entries,
                content_rowid=id,
                tokenize='unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER entries_fts_insert AFTER INSERT ON entries BEGIN
                INSERT INTO entry_fts(rowid, public_id, label, content, search_keywords, search_fields)
                VALUES (new.id, new.public_id, new.label, new.content, new.search_keywords, new.search_fields);
            END;
            CREATE TRIGGER entries_fts_delete AFTER DELETE ON entries BEGIN
                INSERT INTO entry_fts(entry_fts, rowid, public_id, label, content, search_keywords, search_fields)
                VALUES ('delete', old.id, old.public_id, old.label, old.content, old.search_keywords, old.search_fields);
            END;
            CREATE TRIGGER entries_fts_update
            AFTER UPDATE OF public_id, label, content, search_keywords, search_fields ON entries BEGIN
                INSERT INTO entry_fts(entry_fts, rowid, public_id, label, content, search_keywords, search_fields)
                VALUES ('delete', old.id, old.public_id, old.label, old.content, old.search_keywords, old.search_fields);
                INSERT INTO entry_fts(rowid, public_id, label, content, search_keywords, search_fields)
                VALUES (new.id, new.public_id, new.label, new.content, new.search_keywords, new.search_fields);
            END;
            INSERT INTO entry_fts(entry_fts) VALUES('rebuild');
        `);
    }
}

export function roleForExtra(extra, explicitRole = null) {
    if (explicitRole && ENTRY_ROLES.includes(explicitRole)) return explicitRole;
    const ext = extra?.extensions;
    if (ext?.rpgSkeleton === true) return 'skeleton';
    if (ext?.rpgWorldProgression && typeof ext.rpgWorldProgression === 'object' && !Array.isArray(ext.rpgWorldProgression)) {
        return 'world_report';
    }
    if (ext?.multihog?.sceneArchive) return 'scene_archive';
    return 'lore';
}

export function normalizeFieldsInput(fields) {
    if (fields == null) return [];
    const rawList = Array.isArray(fields)
        ? fields
        : (typeof fields === 'object' ? Object.entries(fields).map(([key, value]) => ({ key, value })) : null);
    if (!rawList) throw new TypeError('Entry fields must be an object or array of { key, value }.');
    const seen = new Set();
    const normalized = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object') throw new TypeError('Each entry field must be an object.');
        const key = String(item.key || '').trim();
        if (!key || key.length > 128 || /[\r\n:]/.test(key)) {
            throw new TypeError(`Invalid entry field key "${key}".`);
        }
        const lowered = key.toLowerCase();
        if (seen.has(lowered)) throw new TypeError(`Duplicate entry field key "${key}".`);
        seen.add(lowered);
        if (item.value === null || item.value === undefined) continue;
        const value = String(item.value).trim();
        if (!value) continue;
        normalized.push({ key, value });
    }
    return normalized;
}

export function readEntryFields(database, entryId) {
    return database.prepare('SELECT key, value FROM entry_fields WHERE entry_id = ? ORDER BY ordinal')
        .all(entryId)
        .map(row => ({ key: row.key, value: row.value }));
}

export function writeEntryFields(database, entryId, fields) {
    const normalized = normalizeFieldsInput(fields);
    database.prepare('DELETE FROM entry_fields WHERE entry_id = ?').run(entryId);
    const insert = database.prepare('INSERT INTO entry_fields(entry_id, ordinal, key, value) VALUES (?, ?, ?, ?)');
    normalized.forEach((field, ordinal) => insert.run(entryId, ordinal, field.key, field.value));
    return normalized;
}

export function patchEntryFields(database, entryId, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TypeError('Field patch must be a plain object keyed by field name.');
    }
    for (const [rawKey, rawValue] of Object.entries(patch)) {
        const key = String(rawKey || '').trim();
        if (!key || key.length > 128 || /[\r\n:]/.test(key)) {
            throw new TypeError(`Invalid entry field key "${key}".`);
        }
        const existing = database.prepare('SELECT ordinal, key FROM entry_fields WHERE entry_id = ? AND lower(key) = lower(?)')
            .get(entryId, key);
        if (rawValue === null || rawValue === undefined || !String(rawValue).trim()) {
            if (existing) database.prepare('DELETE FROM entry_fields WHERE entry_id = ? AND ordinal = ?').run(entryId, existing.ordinal);
            continue;
        }
        const value = String(rawValue).trim();
        if (existing) {
            database.prepare('UPDATE entry_fields SET key = ?, value = ? WHERE entry_id = ? AND ordinal = ?')
                .run(key, value, entryId, existing.ordinal);
        } else {
            const nextOrdinal = Number(database.prepare('SELECT coalesce(max(ordinal), -1) + 1 AS next FROM entry_fields WHERE entry_id = ?')
                .get(entryId).next);
            database.prepare('INSERT INTO entry_fields(entry_id, ordinal, key, value) VALUES (?, ?, ?, ?)')
                .run(entryId, nextOrdinal, key, value);
        }
    }
    return readEntryFields(database, entryId);
}

/** Pure prompt renderer: formats structured `entry_fields` rows into readable prompt lines. */
export function renderEntityFields(fields) {
    const items = Array.isArray(fields) ? fields : normalizeFieldsInput(fields);
    if (!items.length) return '';
    return items.map(item => (['Overview', 'Summary'].includes(item.key) && items.length === 1
        ? item.value
        : `${item.key}: ${item.value}`)).join('\n');
}

/** Combine structured identity fields and narrative chronicle cleanly for prompts. */
export function formatEntityBody(fields, chronicle) {
    const rendered = renderEntityFields(fields);
    const body = String(chronicle || '').trim();
    if (rendered && body) return `${rendered}\n\n${body}`;
    return rendered || body;
}

/** Parse legacy `[CORE]…[/CORE]` inner text into ordered `{ key, value }` pairs. */
export function parseCoreInnerFields(inner) {
    const text = String(inner || '').replace(/\r\n/g, '\n').trim();
    if (!text) return [];
    const fields = [];
    const loose = [];
    let current = null;
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trimEnd();
        const match = line.match(LABELED_LINE_PATTERN);
        if (match) {
            if (current) {
                fields.push({ key: current.key, value: current.lines.join('\n').trim() });
            } else if (loose.length && loose.some(Boolean)) {
                fields.push({ key: 'Overview', value: loose.join('\n').trim() });
                loose.length = 0;
            }
            current = { key: match[1].trim(), lines: match[2].trim() ? [match[2].trim()] : [] };
        } else if (current) {
            current.lines.push(line.trim());
        } else {
            loose.push(line.trim());
        }
    }
    if (current) {
        fields.push({ key: current.key, value: current.lines.join('\n').trim() });
    } else if (loose.some(Boolean)) {
        fields.push({ key: 'Overview', value: loose.join('\n').trim() });
    }
    // Deduplicate case-insensitive keys by keeping the latest value cleanly.
    const merged = [];
    const seen = new Map();
    for (const field of fields) {
        if (!field.value) continue;
        const lowered = field.key.toLowerCase();
        if (seen.has(lowered)) {
            merged[seen.get(lowered)] = field;
        } else {
            seen.set(lowered, merged.length);
            merged.push(field);
        }
    }
    return merged;
}

/**
 * Import/upgrade boundary: extract a single `[CORE]…[/CORE]` block out of raw text
 * into ordered fields plus clean chronicle text. Ordinary plain text without a
 * `[CORE]` block returns unchanged (`hasCore: false`).
 */
export function splitEmbeddedCore(content) {
    const text = String(content ?? '');
    const match = text.match(CORE_BLOCK_PATTERN);
    if (!match) return { hasCore: false, fields: [], content: text };
    const fields = parseCoreInnerFields(match[1]);
    const chronicle = text.replace(CORE_BLOCK_PATTERN, '').replace(/\n{3,}/g, '\n\n').trim();
    return { hasCore: true, fields, content: chronicle };
}

/**
 * One-time lossless startup upgrade: moves existing `[CORE]…[/CORE]` blocks
 * from `entries.content` into `entry_fields` inside the caller's transaction.
 */
export function upgradeEmbeddedCores(database, now = Date.now()) {
    let upgraded = 0;
    const rows = database.prepare("SELECT id, content FROM entries WHERE content LIKE '%[CORE]%[/CORE]%'").all();
    for (const row of rows) {
        const split = splitEmbeddedCore(row.content);
        if (!split.hasCore) continue;
        const existing = readEntryFields(database, row.id);
        if (!existing.length && split.fields.length) {
            writeEntryFields(database, row.id, split.fields);
        }
        database.prepare('UPDATE entries SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
            .run(split.content, now, row.id);
        database.prepare(`UPDATE lorebooks SET revision = revision + 1, projection_dirty = 1, updated_at = ?
            WHERE id = (SELECT lorebook_id FROM entries WHERE id = ?)`).run(now, row.id);
        upgraded++;
    }
    return { upgraded };
}

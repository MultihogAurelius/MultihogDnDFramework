import crypto from 'node:crypto';
import { loreEntryHighWater, reserveLoreEntryIds } from './entry-ids.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { userStateDatabasePath } from '../user-state/paths.js';
import { userStateQuickCheckFailures } from '../user-state/quick-check.js';
import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';
import { isSelectedVariantForChat, recordLoreEffect, renameVariantBookReferences } from '../multihog/variant-effects.js';
import { renameBookList, renameBookMetadata, renameEntryBookReferences } from './book-references.js';
import { recordLifecycleEvent } from '../multihog/lifecycle-events.js';
import { assertNoCompanionRun } from '../multihog/companion-run.js';
import { sanitizeScopeState, writeScopeStateWithinTransaction } from './scope-state.js';
import { deleteStoredMap, ensureMapSchema, hasStoredMap, MAP_TABLES, mappedEntryRowIds, readStoredMap, splitEmbeddedMap, upgradeEmbeddedMaps, writeStoredMap } from './map-store.js';
import {
    ensureEntityFieldsSchema,
    ENTITY_FIELDS_TABLES,
    formatEntityBody,
    patchEntryFields,
    readEntryFields,
    renderEntityFields,
    roleForExtra,
    splitEmbeddedCore,
    upgradeEmbeddedCores,
    writeEntryFields,
} from './entity-fields.js';
import { restoreEntrySnapshot, snapshotEntryRow } from './entry-snapshot.js';
import {
    buildLocationPath,
    orderSnapshotsForRestore,
    parentPublicIdForRow,
    resolveImportedLocationParent,
    splitLocationSegments,
    validateParentAssignment,
} from './location-tree.js';

import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import {
    LorebookError,
    LorebookMutationReuseError,
    LorebookNotFoundError,
    LorebookProjectionError,
    LorebookRevisionConflictError,
} from './errors.js';

const STABLE_ID_EXTENSION = 'multihogStableId';
const MAP_SECTION_HINT = /\[MAP\][\s\S]*\[\/MAP\]/i;

/** Map data lives in map tables; a Location's text can no longer carry it. */
function assertNoMapText(content) {
    if (/\[\/?MAP\]/i.test(String(content ?? ''))) {
        throw new TypeError('Map data is stored in map tables; [MAP] text is not accepted in Location content.');
    }
}
/** Entity identity fields live in `entry_fields`; `entries.content` carries chronicle text only. */
function assertNoCoreText(content) {
    if (/\[\/?CORE\]/i.test(String(content ?? ''))) {
        throw new TypeError('Structured entity fields are stored in entry_fields; [CORE] text is not accepted in chronicle content.');
    }
}
const TRANSACTION_DATABASE = Symbol('transaction-database');
const RECEIPT_RETENTION = 100;
const RECEIPT_GLOBAL_RETENTION = 1000;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HISTORY_RETENTION = 5;
const HISTORY_RETENTION_BYTES = 16 * 1024 * 1024;
const PUBLIC_ID_PATTERN = /^([A-Z][A-Z0-9_]{0,31}):([1-9]\d*)$/;
const LORE_RECOVERY_TABLES = Object.freeze([
    'lorebook_metadata',
    'entry_keywords', 'entries', 'scope_books', 'scope_state', 'lore_change_sets', 'mutation_receipts',
    'lorebooks', 'projection_tombstones', 'user_commit_ledger', ...MAP_TABLES, ...ENTITY_FIELDS_TABLES,
]);

function loreRecoveryTables(database) {
    const tables = [...LORE_RECOVERY_TABLES];
    const effects = database.prepare(`SELECT 1 AS ok FROM sqlite_master
        WHERE type = 'table' AND name = 'multihog_variant_effect_sets'`).get();
    if (effects) tables.push('multihog_variant_effect_sets');
    const blobs = database.prepare(`SELECT 1 AS ok FROM sqlite_master
        WHERE type = 'table' AND name = 'multihog_variant_effect_blobs'`).get();
    if (blobs) tables.push('multihog_variant_effect_blobs');
    const events = database.prepare(`SELECT 1 AS ok FROM sqlite_master
        WHERE type = 'table' AND name = 'multihog_lifecycle_events'`).get();
    if (events) tables.push('multihog_lifecycle_events');
    return tables;
}

function json(value) {
    return JSON.stringify(value ?? null);
}

function checksum(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function directoryBytes(directory) {
    if (!fs.existsSync(directory)) return 0;
    return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, item) => {
        const target = path.join(directory, item.name);
        if (item.isDirectory()) return total + directoryBytes(target);
        return total + (item.isFile() ? fs.statSync(target).size : 0);
    }, 0);
}

function normalize(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase();
}

function normalizePrefix(value) {
    const prefix = String(value || 'WI').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 32);
    return /^[A-Z]/.test(prefix) ? prefix : 'WI';
}

function categoryForEntry(entry, explicitCategory) {
    const category = explicitCategory || entry?.extensions?.rpgCategory || 'WI';
    return normalizePrefix(category);
}

function categoryForBookName(name) {
    const lower = String(name || '').toLowerCase();
    if (/(?:^|_)npcs?$/.test(lower)) return 'NPC';
    if (/(?:^|_)locations?$/.test(lower)) return 'LOC';
    if (/(?:^|_)factions?$/.test(lower)) return 'FAC';
    if (/(?:^|_)quests?$/.test(lower)) return 'QUEST';
    if (/(?:^|_)events?$/.test(lower)) return 'EVENT';
    if (/(?:^|_)world$/.test(lower)) return 'WORLD';
    return 'WI';
}

function safeBookFilename(name) {
    const base = sanitize(`${name}.json`);
    if (!base || base === '.json') throw new TypeError('Invalid lorebook name.');
    return base;
}

function splitBookData(data) {
    const source = data && typeof data === 'object' && !Array.isArray(data) ? structuredClone(data) : { entries: {} };
    const entries = source.entries && typeof source.entries === 'object' && !Array.isArray(source.entries)
        ? source.entries
        : {};
    delete source.entries;
    return { metadata: source, entries };
}

function splitEntryData(entry, uid) {
    const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? structuredClone(entry) : {};
    const primary = Array.isArray(source.key) ? source.key.map(String) : [];
    const secondary = Array.isArray(source.keysecondary) ? source.keysecondary.map(String) : [];
    const label = String(source.comment || primary[0] || uid);
    const content = String(source.content || '');
    delete source.uid;
    delete source.key;
    delete source.keysecondary;
    delete source.comment;
    delete source.content;
    return { label, content, primary, secondary, extra: source };
}

function stableIdFromExtra(extra) {
    const value = extra?.extensions?.[STABLE_ID_EXTENSION];
    return typeof value === 'string' && PUBLIC_ID_PATTERN.test(value) ? value : null;
}

function withStableId(extra, publicId) {
    const result = structuredClone(extra || {});
    const extensions = result.extensions && typeof result.extensions === 'object' && !Array.isArray(result.extensions)
        ? { ...result.extensions }
        : {};
    extensions[STABLE_ID_EXTENSION] = publicId;
    result.extensions = extensions;
    return result;
}

function parseExtra(row) {
    try {
        return JSON.parse(row.extra_json || '{}');
    } catch {
        return {};
    }
}

function publicEntry(row, keywords = []) {
    const primary = keywords.filter(item => Number(item.kind) === 0).sort((a, b) => a.ordinal - b.ordinal).map(item => item.value);
    const secondary = keywords.filter(item => Number(item.kind) === 1).sort((a, b) => a.ordinal - b.ordinal).map(item => item.value);
    return {
        uid: Number(row.uid),
        key: primary,
        keysecondary: secondary,
        comment: row.label,
        content: row.content,
        ...withStableId(parseExtra(row), row.public_id),
    };
}

function prepareSearchQuery(query) {
    const tokens = String(query || '').normalize('NFKC').trim().match(/[\p{L}\p{N}_]+/gu) || [];
    if (!tokens.length) return '';
    return tokens.map(token => `"${token.replaceAll('"', '""')}"*`).join(' AND ');
}

export class LorebookRepository {
    #transactionDatabase = null;

    constructor(userRoot, options = {}) {
        this.userRoot = userRoot;
        this.worldsDirectory = options.worldsDirectory || path.join(userRoot, 'worlds');
        this.databasePath = options.databasePath || userStateDatabasePath(userRoot);
        this.testHooks = options.testHooks || {};
        this.projectionError = null;
        if (options[TRANSACTION_DATABASE]) {
            this.database = options[TRANSACTION_DATABASE];
            this.#transactionDatabase = this.database;
            return;
        }
        fs.mkdirSync(this.worldsDirectory, { recursive: true });
        this.database = new DatabaseSync(this.databasePath, {
            allowExtension: false,
            enableForeignKeyConstraints: true,
            timeout: 5000,
        });
        this.database.enableDefensive(true);
        this.database.exec('PRAGMA auto_vacuum = INCREMENTAL');
        this.database.exec('PRAGMA journal_mode = WAL');
        this.database.exec('PRAGMA synchronous = FULL');
        this.database.exec('PRAGMA foreign_keys = ON');
        this.database.exec('PRAGMA recursive_triggers = ON');
        this.database.exec('PRAGMA busy_timeout = 5000');
        this.database.exec('PRAGMA wal_autocheckpoint = 128');
        this.database.exec('PRAGMA journal_size_limit = 8388608');
        this.#ensureSchema();
        this.assertHealthy();
        this.#upgradeEmbeddedMapsAtomically();
        this.#upgradeEmbeddedCoresAtomically();
        this.repairSearchIndexIfNeeded();
        this.reconcileProjections();
    }

    /** Existing `[MAP]` text becomes rows exactly once; unparsable maps are reported, never dropped. */
    #upgradeEmbeddedMapsAtomically() {
        if (!this.database.prepare("SELECT 1 FROM entries WHERE category = 'LOC' AND content LIKE '%[MAP]%[/MAP]%' LIMIT 1").get()) return;
        this.database.exec('BEGIN IMMEDIATE');
        try {
            upgradeEmbeddedMaps(this.database);
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    /** Existing `[CORE]` blocks become `entry_fields` rows once, leaving clean chronicle text. */
    #upgradeEmbeddedCoresAtomically() {
        if (!this.database.prepare("SELECT 1 FROM entries WHERE content LIKE '%[CORE]%[/CORE]%' LIMIT 1").get()) return;
        this.database.exec('BEGIN IMMEDIATE');
        try {
            upgradeEmbeddedCores(this.database);
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    #ensureSchema() {
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS lorebook_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS lorebooks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                projection_dirty INTEGER NOT NULL DEFAULT 1 CHECK (projection_dirty IN (0, 1)),
                projected_revision INTEGER NOT NULL DEFAULT 0 CHECK (projected_revision >= 0),
                projection_checksum TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                public_id TEXT NOT NULL COLLATE NOCASE UNIQUE,
                id_prefix TEXT NOT NULL,
                lorebook_id INTEGER NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
                uid INTEGER NOT NULL CHECK (uid >= 0),
                category TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'lore' CHECK (role IN ('lore', 'skeleton', 'world_report', 'scene_archive')),
                label TEXT NOT NULL,
                normalized_label TEXT NOT NULL,
                parent_id INTEGER REFERENCES entries(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
                content TEXT NOT NULL,
                search_keywords TEXT NOT NULL DEFAULT '',
                search_fields TEXT NOT NULL DEFAULT '',
                extra_json TEXT NOT NULL CHECK (json_valid(extra_json)),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE (lorebook_id, uid)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS entries_lorebook_label ON entries(lorebook_id, normalized_label);
            CREATE TRIGGER IF NOT EXISTS entries_reserve_id AFTER INSERT ON entries BEGIN
                INSERT INTO lorebook_metadata(key, value) VALUES ('entry-id-high-water', CAST(new.id AS TEXT))
                ON CONFLICT(key) DO UPDATE SET value = CAST(max(CAST(value AS INTEGER), new.id) AS TEXT);
            END;
            CREATE TABLE IF NOT EXISTS entry_keywords (
                entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
                kind INTEGER NOT NULL CHECK (kind IN (0, 1)),
                ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
                value TEXT NOT NULL,
                normalized_value TEXT NOT NULL,
                PRIMARY KEY (entry_id, kind, ordinal)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS entry_keywords_normalized ON entry_keywords(normalized_value, entry_id);
            CREATE TABLE IF NOT EXISTS scope_books (
                scope_id TEXT NOT NULL,
                lorebook_id INTEGER NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (scope_id, lorebook_id)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS scope_books_book ON scope_books(lorebook_id, scope_id);
            CREATE TABLE IF NOT EXISTS mutation_receipts (
                scope_id TEXT NOT NULL,
                mutation_id TEXT NOT NULL,
                request_checksum TEXT NOT NULL,
                response_json TEXT NOT NULL CHECK (json_valid(response_json)),
                committed_at INTEGER NOT NULL,
                PRIMARY KEY (scope_id, mutation_id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS scope_state (
                scope_id TEXT PRIMARY KEY,
                state_json TEXT NOT NULL CHECK (json_valid(state_json)),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                updated_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS lore_change_sets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_id TEXT NOT NULL,
                mutation_id TEXT NOT NULL,
                applied INTEGER NOT NULL DEFAULT 1 CHECK (applied IN (0, 1)),
                compressed_payload BLOB NOT NULL,
                raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
                created_at INTEGER NOT NULL,
                UNIQUE (scope_id, mutation_id)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS lore_change_sets_scope ON lore_change_sets(scope_id, id DESC);
            CREATE TABLE IF NOT EXISTS projection_tombstones (
                filename TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL
            ) STRICT;
            CREATE TRIGGER IF NOT EXISTS entry_keywords_insert AFTER INSERT ON entry_keywords BEGIN
                UPDATE entries SET search_keywords = coalesce((
                    SELECT group_concat(value, ' ') FROM (
                        SELECT value FROM entry_keywords WHERE entry_id = new.entry_id ORDER BY kind, ordinal
                    )
                ), '') WHERE id = new.entry_id;
            END;
            CREATE TRIGGER IF NOT EXISTS entry_keywords_delete AFTER DELETE ON entry_keywords BEGIN
                UPDATE entries SET search_keywords = coalesce((
                    SELECT group_concat(value, ' ') FROM (
                        SELECT value FROM entry_keywords WHERE entry_id = old.entry_id ORDER BY kind, ordinal
                    )
                ), '') WHERE id = old.entry_id;
            END;
            CREATE TRIGGER IF NOT EXISTS entry_keywords_update AFTER UPDATE ON entry_keywords BEGIN
                UPDATE entries SET search_keywords = coalesce((
                    SELECT group_concat(value, ' ') FROM (
                        SELECT value FROM entry_keywords WHERE entry_id = old.entry_id ORDER BY kind, ordinal
                    )
                ), '') WHERE id = old.entry_id;
                UPDATE entries SET search_keywords = coalesce((
                    SELECT group_concat(value, ' ') FROM (
                        SELECT value FROM entry_keywords WHERE entry_id = new.entry_id ORDER BY kind, ordinal
                    )
                ), '') WHERE id = new.entry_id;
            END;
        `);
        ensureEntityFieldsSchema(this.database);
        const entryColumns = new Set(this.database.prepare('PRAGMA table_info(entries)').all().map(column => column.name));
        if (!entryColumns.has('parent_id')) {
            this.database.exec('ALTER TABLE entries ADD COLUMN parent_id INTEGER REFERENCES entries(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED');
        }
        this.database.exec(`
            CREATE INDEX IF NOT EXISTS entries_parent ON entries(parent_id);
            CREATE TRIGGER IF NOT EXISTS entries_parent_validate_insert BEFORE INSERT ON entries
            WHEN new.parent_id IS NOT NULL BEGIN
                SELECT RAISE(ABORT, 'Only Location entries can have a parent location.') WHERE new.category <> 'LOC';
                SELECT RAISE(ABORT, 'A Location cannot be its own parent.') WHERE new.parent_id = new.id;
                SELECT RAISE(ABORT, 'Parent entry must be a Location.')
                    WHERE (SELECT category FROM entries WHERE id = new.parent_id) <> 'LOC';
            END;
            CREATE TRIGGER IF NOT EXISTS entries_parent_validate_update BEFORE UPDATE OF parent_id, category ON entries
            WHEN new.parent_id IS NOT NULL BEGIN
                SELECT RAISE(ABORT, 'Only Location entries can have a parent location.') WHERE new.category <> 'LOC';
                SELECT RAISE(ABORT, 'A Location cannot be its own parent.') WHERE new.parent_id = new.id;
                SELECT RAISE(ABORT, 'Parent entry must be a Location.')
                    WHERE (SELECT category FROM entries WHERE id = new.parent_id) <> 'LOC';
                SELECT RAISE(ABORT, 'Location parent cycle detected.') WHERE EXISTS (
                    WITH RECURSIVE anc(id) AS (
                        SELECT new.parent_id
                        UNION ALL
                        SELECT e.parent_id FROM entries e JOIN anc ON e.id = anc.id WHERE e.parent_id IS NOT NULL
                    )
                    SELECT 1 FROM anc WHERE anc.id = new.id
                );
            END;
        `);
        ensureMapSchema(this.database);
        this.database.exec(`
            INSERT INTO lorebook_metadata(key, value) VALUES ('schema-version', '5')
                ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        `);
    }

    assertHealthy() {
        const failures = userStateQuickCheckFailures(this.database).map(row => row.quick_check);
        if (failures.length) throw new Error(`Lorebook SQLite quick_check failed: ${JSON.stringify(failures)}`);
        return true;
    }

    close() {
        if (this.#transactionDatabase) throw new TypeError('A transaction view cannot close its owner database.');
        this.database.close();
    }

    /** Synchronous unit of work on the caller's unified transaction; never publishes files. */
    withTransaction(database, callback) {
        this.#assertWritable();
        if (!database.isTransaction || path.resolve(database.location()) !== path.resolve(this.databasePath)) {
            throw new TypeError('Lore writes require an active transaction on this user database.');
        }
        const view = new LorebookRepository(this.userRoot, {
            worldsDirectory: this.worldsDirectory, databasePath: this.databasePath,
            [TRANSACTION_DATABASE]: database,
        });
        try {
            const result = callback(view);
            if (result?.then) throw new TypeError('Lore transaction callbacks must not yield.');
            return result;
        } finally {
            view.database = null;
            view.#transactionDatabase = null;
        }
    }

    getStatus() {
        const dirtyBooks = Number(this.database.prepare('SELECT COUNT(*) AS count FROM lorebooks WHERE projection_dirty = 1').get().count);
        const tombstones = Number(this.database.prepare('SELECT COUNT(*) AS count FROM projection_tombstones').get().count);
        const walPath = `${this.databasePath}-wal`;
        const history = this.database.prepare(`SELECT count(*) AS count,
            coalesce(sum(length(compressed_payload)), 0) AS bytes FROM lore_change_sets`).get();
        return {
            healthy: !this.projectionError,
            writable: !this.projectionError,
            databasePath: this.databasePath,
            dirtyBooks,
            tombstones,
            databaseBytes: fs.statSync(this.databasePath).size,
            walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
            livePayloadBytes: Number(this.database.prepare(`SELECT
                coalesce(sum(length(content) + length(label) + length(extra_json) + length(search_keywords) + length(search_fields)), 0) AS bytes
                FROM entries`).get().bytes),
            historyRows: Number(history.count),
            historyBytes: Number(history.bytes),
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM mutation_receipts').get().count),
            projectionBytes: directoryBytes(this.worldsDirectory),
            backupBytes: directoryBytes(path.join(this.userRoot, 'backups', 'user-state')),
            error: this.projectionError?.message || null,
        };
    }

    #assertWritable() {
        if (this.projectionError) {
            throw new LorebookProjectionError('Lorebook projections require recovery before writes can continue.', {
                reason: this.projectionError.message,
            });
        }
    }

    #assertVariantTarget(variantId, chatId) {
        if (variantId && !isSelectedVariantForChat(this.database, variantId, chatId)) {
            throw new LorebookError('The owning swipe is no longer selected for this chat.',
                'VARIANT_TARGET_CONFLICT', 409, { variantId, chatId });
        }
    }

    #recordLoreChange({ scopeId, chatId, variantId = null, mutationId, affectedIds = [], bookIds = [], action, now }) {
        const events = this.database.prepare(`SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'multihog_lifecycle_events'`).get();
        if (!events) return;
        const candidate = String(chatId || scopeId || '');
        const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(candidate);
        const variant = variantId ? this.database.prepare(`SELECT message_id, source_run_id
            FROM multihog_message_variants WHERE id = ?`).get(variantId) : null;
        recordLifecycleEvent(this.database, {
            type: 'lore:changed', chatId: chat ? candidate : null,
            variantId, chatRevision: chat ? Number(chat.revision) : null,
            messageId: variant?.message_id || null, generationId: variant?.source_run_id || null,
            mutationId, payload: {
                action, scopeId, scopeRevision: this.getScopeState(scopeId).revision,
                affectedIds: affectedIds.slice(0, 32), affectedIdsTruncated: affectedIds.length > 32,
                ...this.#bookRevisionMetadata(bookIds),
            }, now,
        });
    }

    #bookRevisionMetadata(bookIds) {
        const ids = [...new Set(bookIds)].map(Number);
        const books = ids.slice(0, 32).map(id => {
            const row = this.database.prepare('SELECT revision FROM lorebooks WHERE id = ?').get(id);
            return { bookId: id, revision: row ? Number(row.revision) : null, deleted: !row };
        });
        return { affectedBookIds: ids.slice(0, 32), affectedBookIdsTruncated: ids.length > 32, books };
    }

    #captureBookEvent(details, bookId) {
        details.bookIds.add(Number(bookId));
        for (const row of this.database.prepare('SELECT scope_id FROM scope_books WHERE lorebook_id = ?').all(bookId)) {
            details.scopeIds.add(row.scope_id);
        }
        for (const row of this.database.prepare('SELECT public_id FROM entries WHERE lorebook_id = ?').all(bookId)) {
            details.entryIds.add(row.public_id);
        }
    }

    listBooks() {
        return this.database.prepare(`SELECT id, name, metadata_json AS metadataJson, revision, projected_revision AS projectedRevision,
            projection_dirty AS projectionDirty, projection_checksum AS projectionChecksum, updated_at AS updatedAt,
            EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id) AS scoped
            FROM lorebooks ORDER BY name COLLATE NOCASE`).all().map(row => ({
            ...row,
            metadata: JSON.parse(row.metadataJson || '{}'),
            id: Number(row.id),
            revision: Number(row.revision),
            projectedRevision: Number(row.projectedRevision),
            projectionDirty: Boolean(row.projectionDirty),
            scoped: Boolean(row.scoped),
            updatedAt: Number(row.updatedAt),
        }));
    }

    getBook(name, { unscopedOnly = false } = {}) {
        const book = this.database.prepare(`SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE
            AND (? = 0 OR NOT EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id))`).get(name, Number(unscopedOnly));
        return book ? this.#renderBook(Number(book.id)) : null;
    }

    getBookRevision(name) {
        const row = this.database.prepare('SELECT revision FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
        return row ? Number(row.revision) : 0;
    }

    getBookId(name) {
        return Number(this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name)?.id || 0);
    }

    renameBook({ bookId, name, expectedRevision, mutationId }) {
        if (!Number.isSafeInteger(bookId) || bookId < 1 || !Number.isSafeInteger(expectedRevision)
            || expectedRevision < 1 || typeof mutationId !== 'string' || !mutationId || mutationId.length > 200) {
            throw new LorebookError('Book identity, revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        if (typeof name !== 'string' || !name.trim() || name !== name.trim()
            || Buffer.byteLength(name) > 200 || sanitize(name) !== name) {
            throw new LorebookError('A valid lorebook name is required.', 'INVALID_BOOK_NAME', 400);
        }
        const filename = safeBookFilename(name);
        const scope = `book:${bookId}`;
        const requestChecksum = checksum(json({ action: 'book.rename', bookId, name, expectedRevision }));
        const receipt = this.database.prepare('SELECT request_checksum, response_json FROM mutation_receipts WHERE scope_id = ? AND mutation_id = ?')
            .get(scope, mutationId);
        if (receipt) {
            if (receipt.request_checksum !== requestChecksum) throw new LorebookMutationReuseError();
            this.#ensureRecoveryCommit(mutationId);
            const status = this.getStatus();
            const projectionCurrent = (!status.dirtyBooks && !status.tombstones && !status.error) || this.reconcileProjections();
            const result = JSON.parse(receipt.response_json);
            const book = this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(bookId);
            const data = book?.name === name && Number(book.revision) === result.revision ? this.#renderBook(bookId, book) : null;
            return { ...result, data, projection: projectionCurrent ? 'current' : 'dirty' };
        }
        this.#assertWritable();
        const affected = new Set([bookId]);
        const events = { action: 'book.rename', bookIds: new Set(), scopeIds: new Set(), entryIds: new Set() };
        const now = Date.now();
        const result = this.#projectedTransaction(() => {
            const book = this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(bookId);
            if (!book) throw new LorebookNotFoundError(bookId);
            if (Number(book.revision) !== expectedRevision) throw new LorebookRevisionConflictError(expectedRevision, Number(book.revision));
            for (const row of this.database.prepare('SELECT scope_id FROM scope_books WHERE lorebook_id = ?').all(bookId)) {
                this.#assertScopeIdle(row.scope_id);
            }
            const conflict = this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE AND id != ?').get(name, bookId);
            const fileConflict = this.listBooks().some(row => row.id !== bookId
                && safeBookFilename(row.name).toLowerCase() === filename.toLowerCase());
            if (conflict || fileConflict) throw new LorebookError('A lorebook with that name already exists.', 'BOOK_NAME_CONFLICT', 409);
            this.#captureBookEvent(events, bookId);
            if (book.name !== name) {
                const scoped = this.#isBookScoped(bookId);
                const oldFilename = safeBookFilename(book.name);
                const hadDiskFile = fs.existsSync(path.join(this.worldsDirectory, oldFilename));
                if ((!scoped || book.projection_checksum !== null || hadDiskFile)
                    && oldFilename !== filename && (process.platform !== 'win32' || oldFilename.toLowerCase() !== filename.toLowerCase())) {
                    this.database.prepare('INSERT INTO projection_tombstones(filename, created_at) VALUES (?, ?) ON CONFLICT(filename) DO UPDATE SET created_at = excluded.created_at')
                        .run(oldFilename, now);
                }
                this.database.prepare(`UPDATE lorebooks SET name = ?, metadata_json = ?, revision = revision + 1,
                    projection_dirty = ?, updated_at = ? WHERE id = ?`)
                    .run(name, renameBookMetadata(book.metadata_json, book.name, name), scoped ? 0 : 1, now, bookId);
                this.#renameBookHistoryReferences(book.name, name);
                if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'multihog_variant_effect_sets'").get()) {
                    renameVariantBookReferences(this.database, book.name, name, now);
                }
                for (const row of this.database.prepare('SELECT scope_id, state_json FROM scope_state').all()) {
                    const state = JSON.parse(row.state_json);
                    const books = renameBookList(state.campaignBooks, book.name, name);
                    if (books === state.campaignBooks) continue;
                    state.campaignBooks = books;
                    writeScopeStateWithinTransaction(this.database, row.scope_id, state, now);
                    events.scopeIds.add(row.scope_id);
                }
            }
            const response = { ok: true, bookId, oldName: book.name, name,
                revision: expectedRevision + (book.name === name ? 0 : 1), mutationId };
            this.database.prepare(`INSERT INTO mutation_receipts(scope_id, mutation_id, request_checksum, response_json, committed_at)
                VALUES (?, ?, ?, ?, ?)`).run(scope, mutationId, requestChecksum, json(response), now);
            this.#pruneReceiptsWithinTransaction(scope, now);
            return response;
        }, affected, mutationId, events);
        return { ...result, data: this.getBook(name) };
    }

    #renameBookHistoryReferences(oldName, newName) {
        for (const row of this.database.prepare('SELECT id, compressed_payload FROM lore_change_sets').all()) {
            const changeSet = JSON.parse(zlib.gunzipSync(row.compressed_payload, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'));
            const before = json(changeSet);
            for (const picture of [changeSet.before, changeSet.after]) {
                if (!picture) continue;
                renameEntryBookReferences(picture.entries, oldName, newName);
                if (Object.hasOwn(picture.books || {}, oldName)) {
                    if (Object.hasOwn(picture.books, newName)) {
                        throw new LorebookError('A retained lore history pass uses that name.', 'BOOK_NAME_CONFLICT', 409);
                    }
                    const book = picture.books[oldName];
                    if (book) {
                        book.name = newName;
                        book.metadataJson = renameBookMetadata(book.metadataJson, oldName, newName);
                    }
                    delete picture.books[oldName];
                    Object.defineProperty(picture.books, newName, { value: book, enumerable: true, writable: true, configurable: true });
                }
                const scopeBooks = renameBookList(picture.scopeBooks, oldName, newName);
                if (scopeBooks !== picture.scopeBooks) {
                    if (picture.scopeBooks.includes(newName)) {
                        throw new LorebookError('A retained lore history pass uses that name.', 'BOOK_NAME_CONFLICT', 409);
                    }
                    picture.scopeBooks = this.database.prepare('SELECT value FROM json_each(?) ORDER BY value COLLATE NOCASE')
                        .all(json(scopeBooks)).map(item => item.value);
                }
                if (picture.scopeState?.campaignBooks) picture.scopeState.campaignBooks = renameBookList(picture.scopeState.campaignBooks, oldName, newName);
            }
            for (const leaf of Object.values(changeSet.scopeChanges?.campaignBooks || {})) {
                if (leaf.value) leaf.value = renameBookList(leaf.value, oldName, newName);
            }
            const serialized = json(changeSet);
            if (serialized === before) continue;
            this.database.prepare('UPDATE lore_change_sets SET compressed_payload = ?, raw_bytes = ? WHERE id = ?')
                .run(zlib.gzipSync(serialized), Buffer.byteLength(serialized), row.id);
        }
        let bytes = Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) bytes FROM lore_change_sets').get().bytes);
        for (const row of this.database.prepare('SELECT id, length(compressed_payload) bytes FROM lore_change_sets ORDER BY id').all()) {
            if (bytes <= HISTORY_RETENTION_BYTES) break;
            this.database.prepare('DELETE FROM lore_change_sets WHERE id = ?').run(row.id);
            bytes -= Number(row.bytes);
        }
    }

    replaceBook(name, data, options = {}) {
        this.#assertWritable();
        if (!name) throw new TypeError('Lorebook name is required.');
        const expectedRevision = options.expectedRevision;
        const scopeId = String(options.scopeId || '').trim();
        const now = Date.now();
        const { metadata, entries } = splitBookData(data);
        const affected = new Set();
        const eventDetails = { action: 'book.replace', bookIds: new Set(), scopeIds: new Set(), entryIds: new Set() };
        const result = this.#projectedTransaction(() => {
            let book = this.database.prepare('SELECT * FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
            const actualRevision = Number(book?.revision || 0);
            if (Number.isInteger(expectedRevision) && expectedRevision !== actualRevision) {
                throw new LorebookRevisionConflictError(expectedRevision, actualRevision);
            }
            if (!book) {
                const info = this.database.prepare(`INSERT INTO lorebooks(name, metadata_json, revision,
                    projection_dirty, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)`).run(name, json(metadata), now, now);
                book = this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(info.lastInsertRowid);
            } else {
                this.database.prepare(`UPDATE lorebooks SET metadata_json = ?, revision = revision + 1,
                    projection_dirty = 1, updated_at = ? WHERE id = ?`).run(json(metadata), now, book.id);
                book = this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(book.id);
            }
            const bookId = Number(book.id);
            this.#captureBookEvent(eventDetails, bookId);
            affected.add(bookId);
            if (scopeId) this.#attachScopeWithinTransaction(scopeId, bookId, now);
            const existing = new Map(this.database.prepare('SELECT * FROM entries WHERE lorebook_id = ?').all(bookId)
                .map(row => [Number(row.uid), row]));
            const seen = new Set();
            const orderedEntries = Object.entries(entries).sort(([, left], [, right]) =>
                splitLocationSegments(left?.comment).length - splitLocationSegments(right?.comment).length);
            for (const [rawUid, rawEntry] of orderedEntries) {
                const uid = Number(rawUid);
                if (!Number.isInteger(uid) || uid < 0) throw new TypeError(`Invalid lorebook entry UID: ${rawUid}`);
                seen.add(uid);
                const parts = splitEntryData(rawEntry, uid);
                const current = existing.get(uid);
                const resolvedCategory = categoryForEntry(rawEntry, options.categoryByUid?.[uid] || current?.category
                    || rawEntry?.extensions?.rpgCategory || categoryForBookName(name));
                const importedParent = rawEntry?.parentId !== undefined
                    ? validateParentAssignment(this.database, {
                        entryId: current?.id ?? null,
                        bookId,
                        category: resolvedCategory,
                        parentId: rawEntry.parentId,
                        scopeId,
                    })
                    : (current?.parent_id ?? null);
                const resolvedFromLabel = importedParent === null && resolvedCategory === 'LOC' && parts.label.includes('::')
                    ? resolveImportedLocationParent(this.database, { bookId, scopeId, label: parts.label, category: resolvedCategory })
                    : null;
                const finalParentId = resolvedFromLabel ? resolvedFromLabel.parentRowId : importedParent;
                const finalLabel = resolvedFromLabel ? resolvedFromLabel.leafLabel : parts.label;
                // Import boundary only: external book JSON may still carry embedded map or CORE text.
                const importedMap = this.#splitImportedMap(parts, rawEntry, options.categoryByUid?.[uid] || current?.category
                    || rawEntry?.extensions?.rpgCategory || categoryForBookName(name));
                const importedCore = splitEmbeddedCore(parts.content);
                if (importedCore.hasCore) parts.content = importedCore.content;
                const resolvedRole = roleForExtra(parts.extra, rawEntry?.role);
                if (current) {
                    const category = categoryForEntry(rawEntry, options.categoryByUid?.[uid] || current.category);
                    const extra = withStableId(parts.extra, current.public_id);
                    this.database.prepare(`UPDATE entries SET category = ?, role = ?, label = ?, normalized_label = ?, parent_id = ?, content = ?,
                        extra_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
                        .run(category, resolvedRole, finalLabel, normalize(finalLabel), finalParentId, parts.content, json(extra), now, current.id);
                    this.#replaceKeywords(Number(current.id), parts.primary, parts.secondary);
                    if (rawEntry?.fields !== undefined) writeEntryFields(this.database, Number(current.id), rawEntry.fields);
                    else if (importedCore.hasCore) writeEntryFields(this.database, Number(current.id), importedCore.fields);
                    if (importedMap) writeStoredMap(this.database, Number(current.id), importedMap.document, importedMap.operationIds);
                } else {
                    const entryForInsert = resolvedFromLabel || importedMap || importedCore.hasCore
                        ? { ...rawEntry, comment: finalLabel, content: parts.content, extensions: parts.extra.extensions }
                        : rawEntry;
                    const inserted = this.#insertEntry(bookId, uid, entryForInsert,
                        options.categoryByUid?.[uid] || rawEntry?.extensions?.rpgCategory || categoryForBookName(name), now, false, finalParentId, resolvedRole);
                    if (rawEntry?.fields !== undefined) writeEntryFields(this.database, Number(inserted.id), rawEntry.fields);
                    else if (importedCore.hasCore) writeEntryFields(this.database, Number(inserted.id), importedCore.fields);
                    if (importedMap) writeStoredMap(this.database, Number(inserted.id), importedMap.document, importedMap.operationIds);
                }
            }
            for (const [uid, current] of existing) {
                if (!seen.has(uid)) this.database.prepare('DELETE FROM entries WHERE id = ?').run(current.id);
            }
            return { name: book.name, revision: Number(book.revision), bookId };
        }, affected, '', eventDetails);
        return { ...result, data: this.getBook(name) };
    }

    deleteBook(name) {
        this.#assertWritable();
        const filename = safeBookFilename(name);
        const now = Date.now();
        const eventDetails = { action: 'book.delete', bookIds: new Set(), scopeIds: new Set(), entryIds: new Set() };
        return this.#projectedTransaction(() => {
            const book = this.database.prepare('SELECT id, projection_checksum FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
            if (!book) return { deleted: false, deletedProjection: null };
            const scoped = this.#isBookScoped(Number(book.id));
            const hasDiskFile = fs.existsSync(path.join(this.worldsDirectory, filename));
            this.#captureBookEvent(eventDetails, Number(book.id));
            if (!scoped || book.projection_checksum !== null || hasDiskFile) {
                this.database.prepare(`INSERT INTO projection_tombstones(filename, created_at) VALUES (?, ?)
                    ON CONFLICT(filename) DO UPDATE SET created_at = excluded.created_at`).run(filename, now);
            }
            this.database.prepare('DELETE FROM lorebooks WHERE id = ?').run(book.id);
            return { deleted: true, deletedProjection: !scoped || book.projection_checksum !== null || hasDiskFile ? filename : null };
        }, new Set(), '', eventDetails);
    }

    attachBookToScope(scopeId, bookName) {
        this.#assertWritable();
        const scope = String(scopeId || '').trim();
        if (!scope) throw new TypeError('scopeId is required.');
        const mutationId = `lore:attach:${crypto.randomUUID()}`;
        this.#recoveryTransaction(() => {
            const book = this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(bookName);
            if (!book) throw new LorebookNotFoundError(bookName);
            const now = Date.now();
            const attached = this.#attachScopeWithinTransaction(scope, Number(book.id), now);
            if (Number(attached.changes)) this.#recordLoreChange({
                scopeId: scope, mutationId, bookIds: [Number(book.id)], action: 'scope.attach', now,
            });
        }, mutationId);
        if (this.getStatus().tombstones) this.reconcileProjections();
    }

    #isBookScoped(bookId) {
        return Boolean(this.database.prepare('SELECT 1 FROM scope_books WHERE lorebook_id = ? LIMIT 1').get(bookId));
    }

    #attachScopeWithinTransaction(scopeId, bookId, now) {
        const book = this.database.prepare('SELECT id, name, projection_checksum FROM lorebooks WHERE id = ?').get(bookId);
        const inserted = this.database.prepare(`INSERT INTO scope_books(scope_id, lorebook_id, created_at) VALUES (?, ?, ?)
            ON CONFLICT(scope_id, lorebook_id) DO NOTHING`).run(scopeId, bookId, now);
        if (book) {
            const filename = safeBookFilename(book.name);
            const hasDiskFile = fs.existsSync(path.join(this.worldsDirectory, filename));
            if (book.projection_checksum !== null || hasDiskFile) {
                this.database.prepare(`INSERT INTO projection_tombstones(filename, created_at) VALUES (?, ?)
                    ON CONFLICT(filename) DO UPDATE SET created_at = excluded.created_at`).run(filename, now);
            }
            this.database.prepare(`UPDATE lorebooks SET projection_dirty = 0, projected_revision = 0,
                projection_checksum = NULL WHERE id = ?`).run(bookId);
        }
        return inserted;
    }

    getScopeState(scopeId) {
        const row = this.database.prepare(`SELECT state_json AS stateJson, revision
            FROM scope_state WHERE scope_id = ?`).get(String(scopeId || 'global'));
        return row ? { value: JSON.parse(row.stateJson), revision: Number(row.revision) } : { value: {}, revision: 0 };
    }

    listScopeBooks(scopeId) {
        const scope = String(scopeId || '').trim();
        if (!scope) return [];
        return this.#scopeBookNames(scope);
    }

    #writeScopeStateWithinTransaction(scopeId, state, now) {
        writeScopeStateWithinTransaction(this.database, scopeId, state, now);
    }

    catalog({ scopeId = '', bookNames = [], excludeIds = [] } = {}) {
        const names = Array.isArray(bookNames) ? bookNames.map(String).filter(Boolean) : [];
        const excluded = new Set(Array.isArray(excludeIds) ? excludeIds.map(String) : []);
        const bookIds = this.#resolveBookIds(scopeId, names);
        if (!bookIds.length) return [];
        const placeholders = bookIds.map(() => '?').join(',');
        const rows = this.database.prepare(`SELECT e.id, e.public_id, e.category, e.role, e.label, e.parent_id, e.lorebook_id, b.name AS book,
            json_type(e.extra_json, '$.extensions.rpgSkeleton') = 'true' AS is_skeleton,
            json_type(e.extra_json, '$.extensions.rpgWorldProgression') = 'object' AS is_world_report,
            EXISTS (SELECT 1 FROM map_sites m WHERE m.entry_id = e.id) AS has_map
            FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id
            WHERE e.lorebook_id IN (${placeholders}) ORDER BY e.category, e.id`).all(...bookIds);
        const keywordStatement = this.database.prepare(`SELECT kind, ordinal, value FROM entry_keywords
            WHERE entry_id = ? ORDER BY kind, ordinal`);
        return rows.filter(row => !excluded.has(row.public_id)).map(row => ({
            id: row.public_id,
            category: row.category,
            role: row.role || (row.is_skeleton ? 'skeleton' : row.is_world_report ? 'world_report' : 'lore'),
            label: row.label,
            path: buildLocationPath(this.database, row),
            parentId: parentPublicIdForRow(this.database, row),
            book: row.book,
            isSkeleton: Boolean(row.is_skeleton),
            isWorldReport: !row.is_skeleton && Boolean(row.is_world_report),
            hasMap: Boolean(row.has_map),
            keys: keywordStatement.all(row.id).filter(item => Number(item.kind) === 0).map(item => item.value),
        }));
    }

    readEntriesForEditing(ids, scopeId) {
        if (typeof scopeId !== 'string' || !scopeId) throw new TypeError('An explicit scope is required for editing targets.');
        const values = [...new Set((ids || []).map(String))];
        const ownTransaction = !this.database.isTransaction;
        if (ownTransaction) this.database.exec('BEGIN');
        try {
            const statement = this.database.prepare(`SELECT e.public_id AS id, e.revision, b.id AS bookId, b.revision AS bookRevision
                FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
                WHERE e.public_id = ? AND s.scope_id = ?`);
            const targets = values.map(id => {
                const row = statement.get(id, scopeId);
                if (!row) throw new LorebookNotFoundError(id);
                return { id: row.id, revision: Number(row.revision), bookId: Number(row.bookId), bookRevision: Number(row.bookRevision) };
            });
            const result = { entries: this.readEntries(values), targets };
            if (ownTransaction) this.database.exec('COMMIT');
            return result;
        } catch (error) {
            if (ownTransaction) this.database.exec('ROLLBACK');
            throw error;
        }
    }

    readEntries(ids) {
        const values = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
        if (!values.length) return [];
        const placeholders = values.map(() => '?').join(',');
        const rows = this.database.prepare(`SELECT e.*, b.name AS book FROM entries e
            JOIN lorebooks b ON b.id = e.lorebook_id WHERE e.public_id COLLATE NOCASE IN (${placeholders})`).all(...values);
        const keywordStatement = this.database.prepare('SELECT kind, ordinal, value FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal');
        const mapped = mappedEntryRowIds(this.database, rows.map(row => row.id));
        const byId = new Map(rows.map(row => {
            const fields = readEntryFields(this.database, row.id);
            return [String(row.public_id).toLowerCase(), {
                id: row.public_id,
                book: row.book,
                category: row.category,
                role: row.role || 'lore',
                revision: Number(row.revision),
                parentId: parentPublicIdForRow(this.database, row),
                path: buildLocationPath(this.database, row),
                hasMap: mapped.has(Number(row.id)),
                fields,
                renderedCore: renderEntityFields(fields),
                entry: publicEntry(row, keywordStatement.all(row.id)),
            }];
        }));
        return values.map(id => byId.get(id.toLowerCase())).filter(Boolean);
    }

    /** One entry's stored map with the revisions an editor must capture; never any text. */
    getMap(publicId) {
        const row = this.database.prepare(`SELECT e.*, b.name AS book, b.revision AS book_revision FROM entries e
            JOIN lorebooks b ON b.id = e.lorebook_id WHERE e.public_id = ? COLLATE NOCASE`).get(String(publicId || ''));
        return row ? this.#mapRecord(row) : null;
    }

    /** Every map owned by a scope's books, in stable entry order. */
    listMaps({ scopeId = '' } = {}) {
        const bookIds = this.#resolveBookIds(scopeId, []);
        if (!bookIds.length) return [];
        return this.database.prepare(`SELECT e.*, b.name AS book, b.revision AS book_revision FROM map_sites m
            JOIN entries e ON e.id = m.entry_id JOIN lorebooks b ON b.id = e.lorebook_id
            WHERE e.lorebook_id IN (${bookIds.map(() => '?').join(',')})
            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') <> 'true' ORDER BY e.id`)
            .all(...bookIds).map(row => this.#mapRecord(row)).filter(Boolean);
    }

    #mapRecord(row) {
        const stored = readStoredMap(this.database, row.id);
        if (!stored) return null;
        const path = buildLocationPath(this.database, row);
        return {
            id: row.public_id,
            entryId: row.public_id,
            uid: Number(row.uid),
            book: row.book,
            bookRevision: Number(row.book_revision),
            entryRevision: Number(row.revision),
            label: row.label,
            path,
            siteRoot: stored.document.site || path,
            parentId: parentPublicIdForRow(this.database, row),
            hostEntryId: stored.hostEntryPublicId || null,
            hostAreaId: stored.hostAreaId || null,
            category: row.category,
            document: stored.document,
            operationIds: stored.operationIds,
        };
    }

    searchEntries(query, { scopeId = '', bookNames = [], limit = 20 } = {}) {
        const raw = String(query || '').trim();
        if (!raw) return [];
        const cap = Math.max(1, Math.min(100, Number(limit) || 20));
        const scopeBookIds = this.#resolveBookIds(scopeId, bookNames);
        if (!scopeBookIds.length) return [];
        const placeholders = scopeBookIds.map(() => '?').join(',');
        const ftsQuery = prepareSearchQuery(raw);
        let rows = [];
        if (ftsQuery) {
            try {
                rows = this.database.prepare(`SELECT e.id, e.public_id, e.label, e.content, e.category, b.name AS book,
                    bm25(entry_fts) AS rank FROM entry_fts
                    JOIN entries e ON e.id = entry_fts.rowid JOIN lorebooks b ON b.id = e.lorebook_id
                    WHERE entry_fts MATCH ? AND e.lorebook_id IN (${placeholders}) ORDER BY rank LIMIT ?`)
                    .all(ftsQuery, ...scopeBookIds, cap);
            } catch {
                rows = [];
            }
        }
        if (!rows.length || raw.length < 3 || /[^\p{L}\p{N}_\s-]/u.test(raw)) {
            const needle = `%${normalize(raw)}%`;
            rows = this.database.prepare(`SELECT e.id, e.public_id, e.label, e.content, e.category, b.name AS book,
                0 AS rank FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id
                WHERE e.lorebook_id IN (${placeholders}) AND (lower(e.public_id) LIKE ? OR lower(e.label) LIKE ?
                    OR lower(e.content) LIKE ? OR lower(e.search_keywords) LIKE ? OR lower(e.search_fields) LIKE ?) ORDER BY e.id LIMIT ?`)
                .all(...scopeBookIds, needle, needle, needle, needle, needle, cap);
        }
        return rows.map(row => ({
            id: row.public_id,
            book: row.book,
            category: row.category,
            label: row.label,
            excerpt: formatEntityBody(readEntryFields(this.database, row.id), row.content).slice(0, 240),
            rank: Number(row.rank || 0),
        }));
    }

    #snapshotEntry(row) {
        return snapshotEntryRow(this.database, row);
    }

    captureEntryEffects(ids) {
        return Object.fromEntries([...new Set(ids)].map(id => {
            const row = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(id);
            return [row?.public_id || id, this.#snapshotEntry(row)];
        }));
    }

    #snapshotBookByName(name) {
        const row = this.database.prepare(`SELECT name, metadata_json AS metadataJson, created_at AS createdAt
            FROM lorebooks WHERE name = ? COLLATE NOCASE`).get(name);
        return row ? { name: row.name, metadataJson: row.metadataJson, createdAt: Number(row.createdAt) } : null;
    }

    #scopeBookNames(scopeId) {
        return this.database.prepare(`SELECT b.name FROM scope_books s JOIN lorebooks b ON b.id = s.lorebook_id
            WHERE s.scope_id = ? ORDER BY b.name COLLATE NOCASE`).all(scopeId).map(row => row.name);
    }

    #storeHistoryWithinTransaction(scopeId, mutationId, changeSet, now) {
        const serialized = json(changeSet);
        const compressed = zlib.gzipSync(serialized);
        if (compressed.length > HISTORY_RETENTION_BYTES) return { undoAvailable: false, historyId: null };
        this.database.prepare('DELETE FROM lore_change_sets WHERE scope_id = ? AND applied = 0').run(scopeId);
        const info = this.database.prepare(`INSERT INTO lore_change_sets(scope_id, mutation_id, applied,
            compressed_payload, raw_bytes, created_at) VALUES (?, ?, 1, ?, ?, ?)`)
            .run(scopeId, mutationId, compressed, Buffer.byteLength(serialized), now);
        this.database.prepare(`DELETE FROM lore_change_sets WHERE scope_id = ? AND id NOT IN (
            SELECT id FROM lore_change_sets WHERE scope_id = ? ORDER BY id DESC LIMIT ?
        )`).run(scopeId, scopeId, HISTORY_RETENTION);
        let bytes = Number(this.database.prepare(`SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes
            FROM lore_change_sets`).get().bytes);
        for (const row of this.database.prepare('SELECT id, length(compressed_payload) AS bytes FROM lore_change_sets ORDER BY id').all()) {
            if (bytes <= HISTORY_RETENTION_BYTES) break;
            this.database.prepare('DELETE FROM lore_change_sets WHERE id = ?').run(row.id);
            bytes -= Number(row.bytes);
        }
        const retained = Boolean(this.database.prepare('SELECT 1 FROM lore_change_sets WHERE id = ?').get(info.lastInsertRowid));
        return { undoAvailable: retained, historyId: retained ? Number(info.lastInsertRowid) : null };
    }

    #pruneReceiptsWithinTransaction(scopeId, now) {
        this.database.prepare('DELETE FROM mutation_receipts WHERE committed_at < ?').run(now - RECEIPT_MAX_AGE_MS);
        this.database.prepare(`DELETE FROM mutation_receipts WHERE scope_id = ? AND rowid NOT IN (
            SELECT rowid FROM mutation_receipts WHERE scope_id = ? ORDER BY committed_at DESC, rowid DESC LIMIT ?
        )`).run(scopeId, scopeId, RECEIPT_RETENTION);
        this.database.prepare(`DELETE FROM mutation_receipts WHERE rowid NOT IN (
            SELECT rowid FROM mutation_receipts ORDER BY committed_at DESC, rowid DESC LIMIT ?
        )`).run(RECEIPT_GLOBAL_RETENTION);
    }

    commitEntries({ scopeId = 'global', mutationId, operations = [], scopeState, expectedScopeRevision,
        expectedBookRevisions = {}, variantId = null, chatId = null }) {
        this.#assertWritable();
        if (!mutationId || !Array.isArray(operations)) throw new TypeError('mutationId and operations are required.');
        const scope = String(scopeId || 'global');
        const requestChecksum = checksum(json(variantId
            ? { operations, scopeState, expectedScopeRevision, expectedBookRevisions, variantId, chatId }
            : { operations, scopeState, expectedBookRevisions }));
        const receipt = this.database.prepare(`SELECT request_checksum, response_json FROM mutation_receipts
            WHERE scope_id = ? AND mutation_id = ?`).get(scope, mutationId);
        if (receipt) {
            if (receipt.request_checksum !== requestChecksum) throw new LorebookMutationReuseError();
            if (this.#transactionDatabase) return { ...JSON.parse(receipt.response_json), idempotent: true, projection: 'dirty' };
            this.#ensureRecoveryCommit(mutationId);
            if (this.getStatus().dirtyBooks || this.getStatus().tombstones) this.reconcileProjections();
            return { ...JSON.parse(receipt.response_json), idempotent: true, projection: this.getStatus() };
        }
        const affected = new Set();
        const now = Date.now();
        const response = this.#projectedTransaction(() => {
            this.#assertVariantTarget(variantId, chatId || scope);
            for (const [book, expected] of Object.entries(expectedBookRevisions)) {
                const actual = this.getBookRevision(book);
                if (!Number.isInteger(expected) || expected !== actual) throw new LorebookRevisionConflictError(expected, actual);
            }
            const created = [];
            const updated = [];
            const deleted = [];
            const beforeEntries = {};
            const trackedIds = new Set();
            const beforeBooks = {};
            const trackedBooks = new Set();
            const trackBook = name => {
                const key = String(name || '');
                if (!key || trackedBooks.has(key.toLowerCase())) return;
                trackedBooks.add(key.toLowerCase());
                beforeBooks[key] = this.#snapshotBookByName(key);
            };
            const trackEntry = id => {
                const row = this.#getEntryRow(id);
                const key = String(row.public_id);
                if (!trackedIds.has(key.toLowerCase())) {
                    trackedIds.add(key.toLowerCase());
                    beforeEntries[key] = this.#snapshotEntry(row);
                    const bookName = beforeEntries[key].book;
                    trackBook(bookName);
                }
                return row;
            };
            const scopeBefore = this.getScopeState(scope).value;
            const actualScopeRevision = this.getScopeState(scope).revision;
            if (Number.isInteger(expectedScopeRevision) && expectedScopeRevision !== actualScopeRevision) {
                throw new LorebookRevisionConflictError(expectedScopeRevision, actualScopeRevision);
            }
            const createdByOperation = new Map();
            const resolveRef = value => (typeof value === 'string' && /^\$created:\d+$/.test(value)
                ? createdByOperation.get(Number(value.slice(9))) || value
                : value);
            const resolveHosting = rawHosting => {
                if (!rawHosting || typeof rawHosting !== 'object') return null;
                const ref = rawHosting.hostEntryId == null ? null : resolveRef(rawHosting.hostEntryId);
                if (ref == null) return { hostEntryId: null, hostAreaId: null };
                const hostRow = Number.isInteger(ref)
                    ? this.database.prepare('SELECT id FROM entries WHERE id = ?').get(ref)
                    : this.#getEntryRow(ref);
                return { hostEntryId: Number(hostRow.id), hostAreaId: rawHosting.hostAreaId ? String(rawHosting.hostAreaId) : null };
            };
            const scopeBooksBefore = this.#scopeBookNames(scope);
            for (const [operationIndex, operation] of operations.entries()) {
                if (!operation || typeof operation !== 'object') throw new TypeError(`Invalid operation at index ${operationIndex}.`);
                const op = String(operation.op || '').toLowerCase();
                if (op === 'create') {
                    trackBook(operation.book);
                    const book = this.#ensureBookWithinTransaction(operation.book, operation.bookMetadata, now);
                    affected.add(Number(book.id));
                    if (scope && scope !== 'global') this.#attachScopeWithinTransaction(scope, Number(book.id), now);
                    const uid = operation.uid === undefined ? this.#nextUid(Number(book.id)) : Number(operation.uid);
                    const entry = operation.entry || {
                        uid,
                        comment: operation.label,
                        key: operation.keys || [],
                        keysecondary: operation.secondaryKeys || [],
                        content: operation.content || '',
                        extensions: { ...(operation.extensions || {}), rpgCategory: operation.category || 'WI' },
                    };
                    const resolvedCategory = categoryForEntry(entry, operation.category);
                    if (resolvedCategory === 'LOC') assertNoMapText(entry.content);
                    assertNoCoreText(entry.content);
                    const parentId = operation.parentId === undefined
                        ? null
                        : validateParentAssignment(this.database, {
                            bookId: Number(book.id),
                            category: resolvedCategory,
                            parentId: resolveRef(operation.parentId),
                            scopeId: scope,
                        });
                    const row = this.#insertEntry(Number(book.id), uid, entry, operation.category, now, true, parentId, operation.role);
                    trackedIds.add(String(row.public_id).toLowerCase());
                    beforeEntries[row.public_id] = null;
                    createdByOperation.set(operationIndex, row.public_id);
                    if (operation.fields !== undefined) writeEntryFields(this.database, row.id, operation.fields);
                    if (operation.map) this.#writeMapOperation(row, operation.map.document, operation.map.operationIds, resolveHosting(operation.map.hosting));
                    created.push({ operationIndex, id: row.public_id, book: book.name, uid });
                } else if (['append', 'replace', 'patch', 'delete'].includes(op)) {
                    const row = trackEntry(operation.id);
                    affected.add(Number(row.lorebook_id));
                    if (op === 'append') {
                        if (row.category === 'LOC') assertNoMapText(operation.content);
                        assertNoCoreText(operation.content);
                        const addition = String(operation.content || '').trim();
                        const existing = String(row.content || '').trimEnd();
                        const content = addition && !existing.includes(addition)
                            ? (existing ? `${existing}\n${addition}` : addition)
                            : existing;
                        this.database.prepare('UPDATE entries SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
                            .run(content, now, row.id);
                        updated.push(row.public_id);
                    } else if (op === 'replace') {
                        if (row.category === 'LOC') assertNoMapText(operation.content);
                        assertNoCoreText(operation.content);
                        this.database.prepare('UPDATE entries SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
                            .run(String(operation.content || ''), now, row.id);
                        if (operation.fields !== undefined) writeEntryFields(this.database, row.id, operation.fields);
                        if (operation.patchFields !== undefined) patchEntryFields(this.database, row.id, operation.patchFields);
                        updated.push(row.public_id);
                    } else if (op === 'patch') {
                        const label = operation.label === undefined ? row.label : String(operation.label);
                        const category = operation.category === undefined ? row.category : normalizePrefix(operation.category);
                        if (category !== row.category && hasStoredMap(this.database, row.id)) {
                            throw new TypeError('A mapped Location cannot change category; remove its map first.');
                        }
                        let parentId = row.parent_id == null ? null : Number(row.parent_id);
                        if (operation.parentId !== undefined) {
                            parentId = validateParentAssignment(this.database, {
                                entryId: Number(row.id),
                                bookId: Number(row.lorebook_id),
                                category,
                                parentId: resolveRef(operation.parentId),
                                scopeId: scope,
                            });
                        } else if (category !== 'LOC' && parentId !== null) {
                            throw new TypeError('A Location with a parent cannot change category; clear parentId first.');
                        }
                        if (operation.label !== undefined || operation.parentId !== undefined) {
                            this.#assertNoSiblingDuplicate(Number(row.lorebook_id), parentId, label, Number(row.id));
                        }
                        let nextRole = operation.role === undefined ? row.role : roleForExtra({}, operation.role);
                        if (operation.extensions !== undefined || operation.removeExtensions !== undefined || operation.disabled !== undefined) {
                            if (operation.extensions !== undefined && (!operation.extensions
                                || typeof operation.extensions !== 'object' || Array.isArray(operation.extensions))) {
                                throw new TypeError('Entry extensions must be an object.');
                            }
                            if (operation.removeExtensions !== undefined && (!Array.isArray(operation.removeExtensions)
                                || operation.removeExtensions.length > 32 || operation.removeExtensions.some(key =>
                                    typeof key !== 'string' || !key || key.length > 128))) {
                                throw new TypeError('Removed extension keys must be a bounded string list.');
                            }
                            if (operation.disabled !== undefined && typeof operation.disabled !== 'boolean') {
                                throw new TypeError('Entry disabled must be a boolean.');
                            }
                            const extra = parseExtra(row);
                            extra.extensions = { ...(extra.extensions || {}), ...operation.extensions };
                            for (const key of operation.removeExtensions || []) delete extra.extensions[key];
                            if (operation.disabled !== undefined) extra.disable = operation.disabled;
                            if (operation.role === undefined) nextRole = roleForExtra(extra);
                            this.database.prepare('UPDATE entries SET extra_json = ? WHERE id = ?')
                                .run(json(withStableId(extra, row.public_id)), row.id);
                        }
                        this.database.prepare(`UPDATE entries SET label = ?, normalized_label = ?, category = ?, role = ?, parent_id = ?,
                            revision = revision + 1, updated_at = ? WHERE id = ?`)
                            .run(label, normalize(label), category, nextRole, parentId, now, row.id);
                        if (operation.fields !== undefined) writeEntryFields(this.database, row.id, operation.fields);
                        if (operation.patchFields !== undefined) patchEntryFields(this.database, row.id, operation.patchFields);
                        if (operation.keys !== undefined || operation.secondaryKeys !== undefined) {
                            const currentKeywords = this.database.prepare('SELECT kind, ordinal, value FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal').all(row.id);
                            const primary = operation.keys === undefined
                                ? currentKeywords.filter(item => Number(item.kind) === 0).map(item => item.value)
                                : operation.keys;
                            const secondary = operation.secondaryKeys === undefined
                                ? currentKeywords.filter(item => Number(item.kind) === 1).map(item => item.value)
                                : operation.secondaryKeys;
                            this.#replaceKeywords(Number(row.id), primary, secondary);
                        }
                        updated.push(row.public_id);
                    } else {
                        this.database.prepare('DELETE FROM entries WHERE id = ?').run(row.id);
                        deleted.push(row.public_id);
                    }
                } else if (op === 'setfields') {
                    const row = trackEntry(operation.id);
                    affected.add(Number(row.lorebook_id));
                    if (operation.fields !== undefined) writeEntryFields(this.database, row.id, operation.fields);
                    else if (operation.patch !== undefined) patchEntryFields(this.database, row.id, operation.patch);
                    else throw new TypeError('setFields requires fields or patch.');
                    this.database.prepare('UPDATE entries SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now, row.id);
                    updated.push(row.public_id);
                } else if (op === 'setmap' || op === 'removemap') {
                    const row = trackEntry(operation.id);
                    affected.add(Number(row.lorebook_id));
                    if (op === 'setmap') this.#writeMapOperation(row, operation.document, operation.operationIds, resolveHosting(operation.hosting));
                    else {
                        deleteStoredMap(this.database, row.id);
                        const extra = parseExtra(row);
                        if (extra.extensions && (Object.hasOwn(extra.extensions, 'multihogDungeonMap')
                            || Object.hasOwn(extra.extensions, 'multihogDungeonMapOperationIds'))) {
                            delete extra.extensions.multihogDungeonMap;
                            delete extra.extensions.multihogDungeonMapOperationIds;
                            this.database.prepare('UPDATE entries SET extra_json = ? WHERE id = ?')
                                .run(json(withStableId(extra, row.public_id)), row.id);
                        }
                    }
                    this.database.prepare('UPDATE entries SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now, row.id);
                    updated.push(row.public_id);
                } else if (op === 'consolidate') {
                    const survivor = trackEntry(operation.survivorId);
                    affected.add(Number(survivor.lorebook_id));
                    if (operation.content !== undefined) {
                        if (survivor.category === 'LOC') assertNoMapText(operation.content);
                        assertNoCoreText(operation.content);
                        this.database.prepare('UPDATE entries SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
                            .run(String(operation.content), now, survivor.id);
                    }
                    updated.push(survivor.public_id);
                    for (const id of operation.targetIds || []) {
                        if (String(id).toLowerCase() === String(survivor.public_id).toLowerCase()) continue;
                        const target = trackEntry(id);
                        affected.add(Number(target.lorebook_id));
                        this.database.prepare('DELETE FROM entries WHERE id = ?').run(target.id);
                        deleted.push(target.public_id);
                    }
                } else {
                    throw new TypeError(`Unsupported lorebook operation: ${operation.op}`);
                }
            }
            for (const bookId of affected) {
                this.database.prepare(`UPDATE lorebooks SET revision = revision + 1, projection_dirty = 1,
                    updated_at = ? WHERE id = ?`).run(now, bookId);
            }
            const resolveCreatedReferences = value => {
                if (typeof value === 'string' && /^\$created:\d+$/.test(value)) {
                    return createdByOperation.get(Number(value.slice(9))) || value;
                }
                if (Array.isArray(value)) return value.map(resolveCreatedReferences);
                if (value && typeof value === 'object') {
                    return Object.fromEntries(Object.entries(value)
                        .map(([key, item]) => [key, resolveCreatedReferences(item)]));
                }
                return value;
            };
            const resolvedScopeState = scopeState === undefined ? undefined : resolveCreatedReferences(scopeState);
            if (resolvedScopeState !== undefined) this.#writeScopeStateWithinTransaction(scope, resolvedScopeState, now);
            const afterEntries = {};
            for (const originalId of Object.keys(beforeEntries)) {
                const row = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(originalId);
                afterEntries[originalId] = this.#snapshotEntry(row);
            }
            for (const item of created) {
                const row = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(item.id);
                afterEntries[item.id] = this.#snapshotEntry(row);
                if (!Object.hasOwn(beforeEntries, item.id)) beforeEntries[item.id] = null;
            }
            const afterBooks = {};
            for (const name of Object.keys(beforeBooks)) afterBooks[name] = this.#snapshotBookByName(name);
            const changeSet = {
                before: { entries: beforeEntries, books: beforeBooks, scopeState: scopeBefore, scopeBooks: scopeBooksBefore },
                after: { entries: afterEntries, books: afterBooks, scopeState: this.getScopeState(scope).value,
                    scopeBooks: this.#scopeBookNames(scope) },
            };
            if (variantId) {
                recordLoreEffect(this.database, {
                    variantId, chatId: chatId || scope, scopeId: scope,
                    scopeBefore, scopeAfter: changeSet.after.scopeState,
                    entriesBefore: beforeEntries, entriesAfter: afterEntries, now,
                });
            }
            const history = this.#storeHistoryWithinTransaction(scope, mutationId, changeSet, now);
            const affectedIds = [...new Set([...created.map(item => item.id), ...updated, ...deleted])];
            const result = { ok: true, created, updated: [...new Set(updated)], deleted: [...new Set(deleted)],
                affectedIds, scopeState: this.getScopeState(scope), ...history };
            this.#recordLoreChange({ scopeId: scope, chatId, variantId, mutationId, affectedIds, bookIds: [...affected],
                action: 'entries.commit', now });
            this.database.prepare(`INSERT INTO mutation_receipts(scope_id, mutation_id, request_checksum,
                response_json, committed_at) VALUES (?, ?, ?, ?, ?)`).run(scope, mutationId, requestChecksum, json(result), now);
            this.#pruneReceiptsWithinTransaction(scope, now);
            return result;
        }, affected, mutationId);
        return { ...response, idempotent: false };
    }

    /** Consistent panel view: scoped active bodies only; inactive entries remain outside this read. */
    getScopeView(scopeId) {
        const scope = typeof scopeId === 'string' ? scopeId.trim() : '';
        if (!scope) throw new LorebookError('An explicit lore scope is required.', 'SCOPE_REQUIRED', 400);
        const ownTransaction = !this.database.isTransaction;
        if (ownTransaction) this.database.exec('BEGIN');
        try {
            const scopeState = this.getScopeState(scope);
            const state = scopeState.value;
            const ids = [...new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...(state.pinnedRouterKeys || [])])];
            const scoped = new Set(this.database.prepare(`SELECT e.public_id FROM entries e
                JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ?`).all(scope).map(row => row.public_id));
            const result = { scopeId: scope, scopeState, entries: this.readEntries(ids.filter(id => scoped.has(id))) };
            if (ownTransaction) this.database.exec('COMMIT');
            return result;
        } catch (error) {
            if (ownTransaction) this.database.exec('ROLLBACK');
            throw error;
        }
    }

    /** Scope intents modify server-owned leaves, never accept a browser scope snapshot. */
    commitScopeIntent({ scopeId, expectedRevision, mutationId, action, id, pinned } = {}) {
        const scope = typeof scopeId === 'string' ? scopeId.trim() : '';
        if (!scope || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || typeof mutationId !== 'string' || !mutationId || mutationId.length > 200) {
            throw new LorebookError('Explicit scope, revision and mutation ID are required.', 'REVISION_REQUIRED', 428);
        }
        if (!['set-pin', 'deactivate', 'clear-log'].includes(action)
            || (action !== 'clear-log' && !PUBLIC_ID_PATTERN.test(String(id || '')))
            || (action === 'clear-log' && (id !== undefined || pinned !== undefined))
            || (action === 'set-pin' && typeof pinned !== 'boolean')) {
            throw new LorebookError('A compact ID and valid scope intent are required.', 'INVALID_SCOPE_INTENT', 400);
        }
        const requestChecksum = checksum(json({ action, id, pinned, expectedRevision }));
        const receipt = this.database.prepare('SELECT request_checksum, response_json FROM mutation_receipts WHERE scope_id = ? AND mutation_id = ?')
            .get(scope, mutationId);
        if (receipt) {
            if (receipt.request_checksum !== requestChecksum) throw new LorebookMutationReuseError();
            this.#ensureRecoveryCommit(mutationId);
            return { ...JSON.parse(receipt.response_json), idempotent: true };
        }
        this.#assertWritable();
        return this.#recoveryTransaction(() => {
            this.#assertScopeIdle(scope);
            const before = this.getScopeState(scope);
            if (before.revision !== expectedRevision) throw new LorebookRevisionConflictError(expectedRevision, before.revision);
            const entry = action === 'clear-log' ? null : this.database.prepare(`SELECT e.category FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
                WHERE s.scope_id = ? AND e.public_id = ?`).get(scope, id);
            if (action !== 'clear-log' && !entry) throw new LorebookNotFoundError(id);
            const state = structuredClone(before.value);
            const pins = new Set(state.pinnedRouterKeys || []);
            if (action === 'deactivate' && pins.has(id)) throw new LorebookError('Unpin this entry before deactivating it.', 'ENTRY_PINNED', 409);
            if (action === 'clear-log') {
                if (state.routerLog?.length) state.routerLog = [];
            } else if (action === 'set-pin') {
                if (pinned) {
                    pins.add(id);
                    const field = entry.category === 'WORLD' ? 'activeWorldKeys' : 'activeRouterKeys';
                    state[field] = [...new Set([...(state[field] || []), id])];
                    state.keywordActivatedKeys = (state.keywordActivatedKeys || []).filter(key => key !== id);
                } else pins.delete(id);
                state.pinnedRouterKeys = [...pins];
            } else for (const field of ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys']) {
                if (Array.isArray(state[field])) state[field] = state[field].filter(key => key !== id);
            }
            const changed = json(state) !== json(before.value), now = Date.now();
            if (changed) {
                this.#writeScopeStateWithinTransaction(scope, state, now);
                this.#recordLoreChange({ scopeId: scope, mutationId, affectedIds: id ? [id] : [], action: `scope.${action}`, now });
            }
            const result = { ok: true, changed, scopeId: scope, ...(id ? { id } : {}), action, mutationId,
                revision: this.getScopeState(scope).revision, ...(action === 'set-pin' ? { pinned } : {}) };
            this.database.prepare(`INSERT INTO mutation_receipts(scope_id, mutation_id, request_checksum, response_json, committed_at)
                VALUES (?, ?, ?, ?, ?)`).run(scope, mutationId, requestChecksum, json(result), now);
            this.#pruneReceiptsWithinTransaction(scope, now);
            return { ...result, idempotent: false };
        }, mutationId);
    }

    saveScopeState({ scopeId, mutationId, expectedRevision, state, variantId = null, chatId = null }) {
        this.#assertWritable();
        const scope = String(scopeId || '').trim();
        if (!scope || !mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
            throw new TypeError('scopeId, mutationId, and a non-negative expectedRevision are required.');
        }
        const cleanState = sanitizeScopeState(state);
        const requestChecksum = checksum(json(variantId
            ? { state: cleanState, expectedRevision, variantId, chatId }
            : cleanState));
        const existingReceipt = this.database.prepare(`SELECT request_checksum, response_json FROM mutation_receipts
            WHERE scope_id = ? AND mutation_id = ?`).get(scope, mutationId);
        if (existingReceipt) {
            if (existingReceipt.request_checksum !== requestChecksum) throw new LorebookMutationReuseError();
            this.#ensureRecoveryCommit(mutationId);
            return { ...JSON.parse(existingReceipt.response_json), idempotent: true };
        }
        const now = Date.now();
        return this.#recoveryTransaction(() => {
            this.#assertVariantTarget(variantId, chatId || scope);
            const beforeState = this.getScopeState(scope);
            if (beforeState.revision !== expectedRevision) throw new LorebookRevisionConflictError(expectedRevision, beforeState.revision);
            this.#writeScopeStateWithinTransaction(scope, cleanState, now);
            if (variantId) {
                recordLoreEffect(this.database, {
                    variantId, chatId: chatId || scope, scopeId: scope,
                    scopeBefore: beforeState.value, scopeAfter: this.getScopeState(scope).value, now,
                });
            }
            const result = { ok: true, scopeState: this.getScopeState(scope) };
            this.#recordLoreChange({ scopeId: scope, chatId, variantId, mutationId,
                action: 'scope.save', now });
            this.database.prepare(`INSERT INTO mutation_receipts(scope_id, mutation_id, request_checksum,
                response_json, committed_at) VALUES (?, ?, ?, ?, ?)`)
                .run(scope, mutationId, requestChecksum, json(result), now);
            this.#pruneReceiptsWithinTransaction(scope, now);
            return { ...result, idempotent: false };
        }, mutationId);
    }

    listHistory(scopeId = 'global') {
        return this.database.prepare(`SELECT id, mutation_id AS mutationId, applied, raw_bytes AS rawBytes,
            length(compressed_payload) AS compressedBytes, created_at AS createdAt
            FROM lore_change_sets WHERE scope_id = ? ORDER BY id DESC`).all(String(scopeId || 'global')).map(row => ({
            ...row, id: Number(row.id), applied: Boolean(row.applied), rawBytes: Number(row.rawBytes),
            compressedBytes: Number(row.compressedBytes), createdAt: Number(row.createdAt),
        }));
    }

    /** Opaque revision covers the history cursor, live scope and associated book revisions. */
    inspectHistory(scopeId) {
        const scope = String(scopeId || '').trim();
        if (!scope) throw new LorebookError('An explicit lore scope is required.', 'SCOPE_REQUIRED', 400);
        const history = this.listHistory(scope);
        const scopeRevision = Number(this.database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scope)?.revision || 0);
        const books = this.database.prepare(`SELECT b.id, b.name, b.revision FROM scope_books s
            JOIN lorebooks b ON b.id = s.lorebook_id WHERE s.scope_id = ? ORDER BY b.id`).all(scope);
        return { scopeId: scope, revision: checksum(json({ history, scopeRevision, books })), history, scopeRevision };
    }

    /** Public history intents never infer a scope, cursor or retry identity. */
    commitHistory({ scopeId, action, expectedRevision, mutationId } = {}) {
        const scope = typeof scopeId === 'string' ? scopeId.trim() : '';
        if (!scope) throw new LorebookError('An explicit lore scope is required.', 'SCOPE_REQUIRED', 400);
        if (!['undo', 'redo', 'clear'].includes(action)) throw new LorebookError('Unknown history action.', 'INVALID_HISTORY_ACTION', 400);
        if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)
            || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200) {
            throw new LorebookError('An inspected history revision and mutation ID are required.', 'REVISION_REQUIRED', 428);
        }
        const requestChecksum = checksum(json({ action, expectedRevision }));
        const receipt = this.database.prepare(`SELECT request_checksum, response_json FROM mutation_receipts
            WHERE scope_id = ? AND mutation_id = ?`).get(scope, mutationId);
        if (receipt) {
            if (receipt.request_checksum !== requestChecksum) throw new LorebookMutationReuseError();
            this.#ensureRecoveryCommit(mutationId);
            if (this.getStatus().dirtyBooks || this.getStatus().tombstones) this.reconcileProjections();
            return { ...JSON.parse(receipt.response_json), idempotent: true, projection: this.getStatus() };
        }
        this.#assertWritable();
        const result = this.#applyHistory(scope, action === 'redo', { action, expectedRevision, mutationId, requestChecksum });
        if (action === 'clear' && !this.#transactionDatabase) this.database.exec('PRAGMA incremental_vacuum');
        return result;
    }

    deleteScope(scopeId) {
        const scope = String(scopeId || '').trim();
        if (!scope) throw new TypeError('scopeId is required.');
        const mutationId = `lore:scope-delete:${crypto.randomUUID()}`;
        return this.#recoveryTransaction(() => {
            const bookIds = this.database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ?').all(scope)
                .map(row => Number(row.lorebook_id));
            this.database.prepare('DELETE FROM lore_change_sets WHERE scope_id = ?').run(scope);
            this.database.prepare('DELETE FROM mutation_receipts WHERE scope_id = ?').run(scope);
            this.database.prepare('DELETE FROM scope_books WHERE scope_id = ?').run(scope);
            const state = this.database.prepare('DELETE FROM scope_state WHERE scope_id = ?').run(scope);
            if (bookIds.length || Number(state.changes)) this.#recordLoreChange({
                scopeId: scope, mutationId, bookIds, action: 'scope.delete', now: Date.now(),
            });
            return { deleted: Number(state.changes) > 0 };
        }, mutationId);
    }

    #applyHistory(scopeId, redo, request) {
        this.#assertWritable();
        const affected = new Set();
        const now = Date.now();
        const eventDetails = { action: `history.${request.action}`, bookIds: new Set(),
            scopeIds: new Set([scopeId]), entryIds: new Set() };
        const result = this.#projectedTransaction(() => {
            if (this.inspectHistory(scopeId).revision !== request.expectedRevision) {
                throw new LorebookRevisionConflictError(request.expectedRevision, this.inspectHistory(scopeId).revision);
            }
            this.#assertScopeIdle(scopeId);
            const complete = value => {
                const { scopeState: _scopeState, ...summary } = value;
                const response = { ...summary, ...this.inspectHistory(scopeId), mutationId: request.mutationId,
                    action: request.action, idempotent: false };
                this.database.prepare(`INSERT INTO mutation_receipts(scope_id, mutation_id, request_checksum,
                    response_json, committed_at) VALUES (?, ?, ?, ?, ?)`).run(scopeId, request.mutationId,
                    request.requestChecksum, json(response), now);
                this.#pruneReceiptsWithinTransaction(scopeId, now);
                return response;
            };
            if (request.action === 'clear') {
                const removed = this.database.prepare('DELETE FROM lore_change_sets WHERE scope_id = ?').run(scopeId);
                return complete({ ok: true, changed: Number(removed.changes) > 0, cleared: Number(removed.changes) });
            }
            const row = this.database.prepare(`SELECT * FROM lore_change_sets WHERE scope_id = ? AND applied = ?
                ORDER BY id ${redo ? 'ASC' : 'DESC'} LIMIT 1`).get(scopeId, redo ? 0 : 1);
            if (!row) return complete({ ok: true, changed: false,
                undoAvailable: this.listHistory(scopeId).some(item => item.applied), scopeState: this.getScopeState(scopeId) });
            const changeSet = JSON.parse(zlib.gunzipSync(row.compressed_payload).toString('utf8'));
            const target = redo ? changeSet.after : changeSet.before;
            const source = redo ? changeSet.before : changeSet.after;
            const leaf = (value, key) => Object.hasOwn(value || {}, key) ? { exists: true, value: value[key] } : { exists: false };
            const scopeChanges = changeSet.scopeChanges || Object.fromEntries([...new Set([
                ...Object.keys(changeSet.before.scopeState || {}), ...Object.keys(changeSet.after.scopeState || {}),
            ])].flatMap(key => {
                const before = leaf(changeSet.before.scopeState, key), after = leaf(changeSet.after.scopeState, key);
                return json(before) === json(after) ? [] : [[key, { before, after }]];
            }));
            eventDetails.entryIds = new Set([...Object.keys(changeSet.before.entries || {}), ...Object.keys(changeSet.after.entries || {})]);
            this.#assertHistoryPicture(scopeId, source, target, eventDetails.entryIds, scopeChanges, redo);
            const bookNames = new Set([
                ...Object.keys(changeSet.before.books || {}), ...Object.keys(changeSet.after.books || {}),
            ]);
            for (const [name, state] of Object.entries(target.books || {})) {
                if (!state) continue;
                const book = this.#ensureBookWithinTransaction(name, JSON.parse(state.metadataJson || '{}'), now);
                this.database.prepare('UPDATE lorebooks SET metadata_json = ?, projection_dirty = 1, updated_at = ? WHERE id = ?')
                    .run(state.metadataJson, now, book.id);
                affected.add(Number(book.id));
            }
            const entryIds = new Set([
                ...Object.keys(changeSet.before.entries || {}), ...Object.keys(changeSet.after.entries || {}),
            ]);
            for (const publicId of entryIds) {
                const current = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(publicId);
                if (current) {
                    affected.add(Number(current.lorebook_id));
                    this.database.prepare('DELETE FROM entries WHERE id = ?').run(current.id);
                }
            }
            const restoredSnapshots = orderSnapshotsForRestore([...entryIds].map(id => target.entries?.[id]).filter(Boolean));
            for (const snapshot of restoredSnapshots) {
                const current = source.entries?.[snapshot.publicId];
                const book = this.#ensureBookWithinTransaction(snapshot.book, {}, now);
                affected.add(Number(book.id));
                restoreEntrySnapshot(this.database, {
                    bookId: book.id,
                    snapshot,
                    revision: Math.max(1, Number(snapshot.revision) + 1, Number(current?.revision || 0) + 1),
                    createdAt: snapshot.createdAt || now,
                    updatedAt: now,
                });
            }
            for (const name of bookNames) {
                if (target.books?.[name]) continue;
                const book = this.database.prepare('SELECT id, projection_checksum FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
                if (!book) continue;
                const scoped = this.#isBookScoped(Number(book.id));
                const filename = safeBookFilename(name);
                this.#captureBookEvent(eventDetails, Number(book.id));
                if (!scoped || book.projection_checksum !== null || fs.existsSync(path.join(this.worldsDirectory, filename))) {
                    this.database.prepare(`INSERT INTO projection_tombstones(filename, created_at) VALUES (?, ?)
                        ON CONFLICT(filename) DO UPDATE SET created_at = excluded.created_at`).run(filename, now);
                }
                this.database.prepare('DELETE FROM lorebooks WHERE id = ?').run(book.id);
                affected.delete(Number(book.id));
            }
            this.database.prepare('DELETE FROM scope_books WHERE scope_id = ?').run(scopeId);
            for (const name of target.scopeBooks || []) {
                const book = this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
                if (book) this.#attachScopeWithinTransaction(scopeId, Number(book.id), now);
            }
            const liveScope = this.getScopeState(scopeId).value;
            const restoredScope = structuredClone(liveScope);
            for (const [key, change] of Object.entries(scopeChanges)) {
                const targetLeaf = redo ? change.after : change.before;
                if (targetLeaf.exists) restoredScope[key] = structuredClone(targetLeaf.value);
                else delete restoredScope[key];
            }
            const deletedIds = new Set([...entryIds].filter(id => !target.entries?.[id]));
            for (const key of ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']) {
                if (!Array.isArray(restoredScope[key])) continue;
                const cleaned = restoredScope[key].filter(id => !deletedIds.has(id));
                if (cleaned.length === restoredScope[key].length) continue;
                restoredScope[key] = cleaned;
                scopeChanges[key] ||= { before: leaf(liveScope, key), after: leaf(liveScope, key) };
                scopeChanges[key][redo ? 'after' : 'before'] = leaf(restoredScope, key);
            }
            changeSet.scopeChanges = scopeChanges;
            const serialized = json(changeSet), compressed = zlib.gzipSync(serialized);
            const historyBytes = Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) n FROM lore_change_sets').get().n);
            if (historyBytes - row.compressed_payload.length + compressed.length > HISTORY_RETENTION_BYTES) {
                throw new LorebookError('History reference cleanup exceeds the undo budget. Clear older history before retrying.', 'HISTORY_LIMIT', 409);
            }
            this.database.prepare('UPDATE lore_change_sets SET compressed_payload = ?, raw_bytes = ? WHERE id = ?')
                .run(compressed, Buffer.byteLength(serialized), row.id);
            this.#writeScopeStateWithinTransaction(scopeId, restoredScope, now);
            this.#touchBooks(affected, now);
            this.database.prepare('UPDATE lore_change_sets SET applied = ? WHERE id = ?').run(redo ? 1 : 0, row.id);
            return complete({
                ok: true, changed: true, historyId: Number(row.id), direction: redo ? 'redo' : 'undo',
                affectedIds: [...entryIds], undoAvailable: true,
                scopeState: this.getScopeState(scopeId),
            });
        }, affected, request.mutationId, eventDetails);
        return result;
    }

    #assertScopeIdle(scopeId) {
        if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'multihog_utility_runs'").get()) {
            try { assertNoCompanionRun(this.database, scopeId); }
            catch (error) { throw new LorebookError(error.message, error.code, error.status, error.details); }
        }
        if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'multihog_generation_runs'").get()
            && (this.database.prepare(`SELECT 1 FROM multihog_generation_runs WHERE chat_id = ?
                AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed') LIMIT 1`).get(scopeId)
            || this.database.prepare(`SELECT 1 FROM multihog_generation_jobs WHERE chat_id = ?
                AND status NOT IN ('succeeded', 'waived', 'cancelled') LIMIT 1`).get(scopeId))) {
            throw new LorebookError('Finish or cancel this campaign\'s jobs before changing lore scope or history.', 'GENERATION_IN_PROGRESS', 409);
        }
    }

    #assertHistoryPicture(scopeId, source, target, entryIds, scopeChanges, redo) {
        const comparable = snapshot => {
            if (!snapshot) return null;
            const { revision: _revision, createdAt: _createdAt, ...value } = snapshot;
            return { ...value, map: value.map ?? null };
        };
        const conflict = () => { throw new LorebookError('Live lore no longer matches this history pass. Reload and review it.',
            'HISTORY_PICTURE_CONFLICT', 409); };
        for (const id of entryIds) {
            const row = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(id);
            if (json(comparable(this.#snapshotEntry(row))) !== json(comparable(source.entries?.[id]))) conflict();
        }
        for (const [name, snapshot] of Object.entries(source.books || {})) {
            if (json(comparable(this.#snapshotBookByName(name))) !== json(comparable(snapshot))) conflict();
            if (!target.books?.[name] && snapshot) {
                const book = this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
                if (this.database.prepare('SELECT public_id FROM entries WHERE lorebook_id = ?').all(book.id)
                    .some(row => !entryIds.has(row.public_id))) conflict();
                if (this.database.prepare('SELECT 1 FROM scope_books WHERE lorebook_id = ? AND scope_id != ? LIMIT 1')
                    .get(book.id, scopeId)) conflict();
            }
        }
        const liveScope = this.getScopeState(scopeId).value;
        for (const [key, change] of Object.entries(scopeChanges)) {
            const actual = Object.hasOwn(liveScope, key) ? { exists: true, value: liveScope[key] } : { exists: false };
            if (json(actual) !== json(redo ? change.before : change.after)) conflict();
        }
        if (json(this.#scopeBookNames(scopeId)) !== json(source.scopeBooks || [])) conflict();
    }

    moveEntry({ id, targetBook, copy = false, targetUid, scopeId = '' }) {
        this.#assertWritable();
        const affected = new Set();
        const now = Date.now();
        return this.#projectedTransaction(() => {
            const source = this.#getEntryRow(id);
            const sourceKeywords = this.database.prepare('SELECT kind, ordinal, value FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal').all(source.id);
            const target = this.#ensureBookWithinTransaction(targetBook, {}, now);
            affected.add(Number(source.lorebook_id));
            affected.add(Number(target.id));
            if (scopeId) this.#attachScopeWithinTransaction(scopeId, Number(target.id), now);
            const uid = targetUid === undefined ? this.#nextUid(Number(target.id)) : Number(targetUid);
            if (copy) {
                const entry = publicEntry(source, sourceKeywords);
                delete entry.extensions?.[STABLE_ID_EXTENSION];
                const created = this.#insertEntry(Number(target.id), uid, entry, source.category, now, true);
                this.#touchBooks(affected, now);
                return { ok: true, id: created.public_id, sourceId: source.public_id, copied: true, targetBook, uid };
            }
            this.database.prepare(`UPDATE entries SET lorebook_id = ?, uid = ?, revision = revision + 1,
                updated_at = ? WHERE id = ?`).run(target.id, uid, now, source.id);
            this.#touchBooks(affected, now);
            return { ok: true, id: source.public_id, copied: false, targetBook, uid };
        }, affected);
    }

    rebuildSearchIndex() {
        this.#immediateTransaction(() => {
            this.database.exec("INSERT INTO entry_fts(entry_fts) VALUES('rebuild')");
        });
    }

    verifySearchIndex() {
        try {
            this.database.exec("INSERT INTO entry_fts(entry_fts, rank) VALUES('integrity-check', 1)");
            return true;
        } catch {
            return false;
        }
    }

    repairSearchIndexIfNeeded() {
        if (this.verifySearchIndex()) return false;
        this.rebuildSearchIndex();
        if (!this.verifySearchIndex()) throw new Error('Lorebook FTS5 integrity repair failed.');
        return true;
    }

    reconcileProjections() {
        try {
            const tombstones = this.database.prepare('SELECT filename FROM projection_tombstones').all();
            for (const row of tombstones) {
                fs.rmSync(path.join(this.worldsDirectory, row.filename), { force: true });
                this.#recoveryTransaction(() => {
                    this.database.prepare('DELETE FROM projection_tombstones WHERE filename = ?').run(row.filename);
                });
            }
            const scopedBooks = this.database.prepare(`SELECT id, name FROM lorebooks
                WHERE EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id)
                AND (projection_dirty = 1 OR projection_checksum IS NOT NULL) ORDER BY id`).all();
            for (const book of scopedBooks) {
                const destination = path.join(this.worldsDirectory, safeBookFilename(book.name));
                fs.rmSync(destination, { force: true });
                this.#recoveryTransaction(() => {
                    this.database.prepare(`UPDATE lorebooks SET projection_dirty = 0, projected_revision = 0,
                        projection_checksum = NULL WHERE id = ?`).run(book.id);
                });
            }
            const books = this.database.prepare(`SELECT * FROM lorebooks
                WHERE NOT EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id) ORDER BY id`).all();
            for (const book of books) {
                const rendered = json(this.#renderBook(Number(book.id), book));
                const renderedChecksum = checksum(rendered);
                const destination = path.join(this.worldsDirectory, safeBookFilename(book.name));
                let currentChecksum = null;
                try {
                    currentChecksum = checksum(fs.readFileSync(destination, 'utf8'));
                } catch {
                    currentChecksum = null;
                }
                const requiresWrite = Number(book.projection_dirty) === 1
                    || Number(book.projected_revision) !== Number(book.revision)
                    || book.projection_checksum !== renderedChecksum
                    || currentChecksum !== renderedChecksum;
                if (requiresWrite) {
                    this.testHooks.beforeProjectionPublish?.({ bookId: Number(book.id), destination });
                    writeFileAtomicSync(destination, rendered, 'utf8');
                }
                if (requiresWrite || Number(book.projection_dirty) === 1) {
                    this.#recoveryTransaction(() => {
                        this.database.prepare(`UPDATE lorebooks SET projection_dirty = 0, projected_revision = revision,
                            projection_checksum = ? WHERE id = ?`).run(renderedChecksum, book.id);
                    });
                }
            }
            this.projectionError = null;
            return true;
        } catch (error) {
            this.projectionError = error;
            return false;
        }
    }

    #immediateTransaction(callback) {
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const result = callback();
            this.database.exec('COMMIT');
            return result;
        } catch (error) {
            try { this.database.exec('ROLLBACK'); } catch { /* transaction already ended */ }
            throw error;
        }
    }

    #ensureRecoveryCommit(mutationId) {
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        if (!recovery) return;
        const ledger = this.database.prepare(`SELECT sequence, result_checksum FROM user_commit_ledger
            WHERE mutation_id = ?`).get(mutationId);
        if (ledger && !recovery.hasCommit(ledger.sequence, mutationId)) {
            recovery.commit(ledger.sequence, mutationId, ledger.result_checksum);
        }
    }

    #recoveryTransaction(callback, requestedMutationId = '') {
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        if (!recovery) return this.#immediateTransaction(callback);
        recovery.reconcileCommittedLedger(this.database);
        const sequence = recovery.reserveSequence();
        const mutationId = requestedMutationId || `lore:${crypto.randomUUID()}`;
        const requestChecksum = checksum(json({ mutationId }));
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = loreRecoveryTables(this.database).map(table => ({ table, session: this.database.createSession({ table }) }));
        try {
            const result = callback();
            const resultChecksum = checksum(json(result));
            this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                result_checksum, committed_at) VALUES (?, ?, 'lorebook', ?, ?, ?)`)
                .run(sequence, mutationId, requestChecksum, resultChecksum, Date.now());
            const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                .filter(item => item.data.length > 0);
            recovery.prepare(sequence, mutationId, requestChecksum, changesets);
            this.database.exec('COMMIT');
            recovery.commit(sequence, mutationId, resultChecksum);
            return result;
        } catch (error) {
            try { this.database.exec('ROLLBACK'); } catch { /* transaction already ended */ }
            throw error;
        } finally {
            for (const item of sessions) item.session.close();
        }
    }

    #projectedTransaction(callback, affectedBookIds, requestedMutationId = '', eventDetails = {}) {
        if (this.#transactionDatabase) {
            if (!this.database.isTransaction) throw new TypeError('The owning lore transaction has ended.');
            const result = callback();
            const revisions = [...affectedBookIds].map(id => this.database.prepare(
                'SELECT name, revision FROM lorebooks WHERE id = ?').get(id)).filter(Boolean);
            return { ...result, revisions, projection: 'dirty', projectionWarnings: [] };
        }
        const temporaryFiles = [];
        let result;
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        recovery?.reconcileCommittedLedger(this.database);
        const sequence = recovery?.reserveSequence();
        const recoveryMutationId = requestedMutationId || `lore:${crypto.randomUUID()}`;
        const requestChecksum = checksum(json({ mutationId: recoveryMutationId }));
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = recovery ? loreRecoveryTables(this.database).map(table => ({ table,
            session: this.database.createSession({ table }) })) : [];
        try {
            result = callback();
            const eventTable = this.database.prepare(`SELECT 1 FROM sqlite_master
                WHERE type = 'table' AND name = 'multihog_lifecycle_events'`).get();
            if (eventTable && !this.database.prepare(`SELECT 1 FROM multihog_lifecycle_events
                WHERE event_type = 'lore:changed' AND mutation_id = ? LIMIT 1`).get(recoveryMutationId)) {
                const details = {
                    bookIds: eventDetails.bookIds || new Set(), scopeIds: eventDetails.scopeIds || new Set(),
                    entryIds: eventDetails.entryIds || new Set(result?.affectedIds || (result?.id ? [result.id] : [])),
                };
                for (const bookId of affectedBookIds) this.#captureBookEvent(details, bookId);
                const affectedIds = [...details.entryIds];
                // Preserve deleted identities and notify actual associations, never name prefixes.
                for (const scopeId of details.scopeIds.size ? details.scopeIds : [null]) {
                    const chat = scopeId ? this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(scopeId) : null;
                    recordLifecycleEvent(this.database, {
                        type: 'lore:changed', mutationId: recoveryMutationId, chatId: chat ? scopeId : null,
                        chatRevision: chat ? Number(chat.revision) : null,
                        payload: {
                            action: eventDetails.action || 'lore.mutation', scopeId,
                            ...this.#bookRevisionMetadata([...details.bookIds]),
                            affectedIds: affectedIds.slice(0, 32), affectedIdsTruncated: affectedIds.length > 32,
                            deletedProjection: result?.deletedProjection || null,
                        },
                    });
                }
            }
            for (const bookId of affectedBookIds) {
                const book = this.database.prepare(`SELECT *,
                    EXISTS (SELECT 1 FROM scope_books WHERE lorebook_id = lorebooks.id) AS scoped
                    FROM lorebooks WHERE id = ?`).get(bookId);
                if (!book) continue;
                if (Number(book.scoped)) {
                    this.database.prepare(`UPDATE lorebooks SET projection_dirty = 0, projected_revision = 0,
                        projection_checksum = NULL WHERE id = ?`).run(bookId);
                    continue;
                }
                const destination = path.join(this.worldsDirectory, safeBookFilename(book.name));
                const temporary = path.join(this.worldsDirectory, `.${path.basename(destination)}.${crypto.randomUUID()}.pending`);
                const serialized = json(this.#renderBook(Number(book.id), book));
                writeFileAtomicSync(temporary, serialized, 'utf8');
                temporaryFiles.push({ bookId: Number(book.id), destination, temporary, serialized });
            }
            if (recovery) {
                const resultChecksum = checksum(json(result));
                this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                    result_checksum, committed_at) VALUES (?, ?, 'lorebook', ?, ?, ?)`)
                    .run(sequence, recoveryMutationId, requestChecksum, resultChecksum, Date.now());
                const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                    .filter(item => item.data.length > 0);
                recovery.prepare(sequence, recoveryMutationId, requestChecksum, changesets);
            }
            this.testHooks.beforeDatabaseCommit?.();
            this.database.exec('COMMIT');
            if (recovery) recovery.commit(sequence, recoveryMutationId, checksum(json(result)));
        } catch (error) {
            try { this.database.exec('ROLLBACK'); } catch { /* transaction already ended */ }
            for (const item of temporaryFiles) fs.rmSync(item.temporary, { force: true });
            throw error;
        } finally {
            for (const item of sessions) item.session.close();
        }

        const projectionFailures = [];
        for (const item of temporaryFiles) {
            try {
                this.testHooks.beforeProjectionPublish?.(item);
                fs.renameSync(item.temporary, item.destination);
                this.#recoveryTransaction(() => {
                    this.database.prepare(`UPDATE lorebooks SET projection_dirty = 0,
                        projected_revision = revision, projection_checksum = ? WHERE id = ?`)
                        .run(checksum(item.serialized), item.bookId);
                });
            } catch (error) {
                projectionFailures.push({ bookId: item.bookId, error });
                fs.rmSync(item.temporary, { force: true });
            }
        }
        const tombstones = this.database.prepare('SELECT filename FROM projection_tombstones').all();
        for (const row of tombstones) {
            try {
                this.testHooks.beforeProjectionDelete?.(row.filename);
                fs.rmSync(path.join(this.worldsDirectory, row.filename), { force: true });
                this.#recoveryTransaction(() => {
                    this.database.prepare('DELETE FROM projection_tombstones WHERE filename = ?').run(row.filename);
                });
            } catch (error) {
                projectionFailures.push({ filename: row.filename, error });
            }
        }
        if (projectionFailures.length) {
            this.projectionError = new Error(projectionFailures.map(item => item.error.message).join('; '));
        }
        const revisions = [...affectedBookIds].map(bookId => {
            const row = this.database.prepare('SELECT name, revision, projection_dirty FROM lorebooks WHERE id = ?').get(bookId);
            return row ? { name: row.name, revision: Number(row.revision), projectionDirty: Boolean(row.projection_dirty) } : null;
        }).filter(Boolean);
        return {
            ...result,
            revisions,
            projection: projectionFailures.length ? 'dirty' : 'current',
            projectionWarnings: projectionFailures.map(item => item.error.message),
        };
    }

    #ensureBookWithinTransaction(name, metadata = {}, now = Date.now()) {
        if (!name) throw new TypeError('Target lorebook name is required.');
        let book = this.database.prepare('SELECT * FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
        if (!book) {
            const info = this.database.prepare(`INSERT INTO lorebooks(name, metadata_json, revision,
                projection_dirty, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)`).run(name, json(metadata || {}), now, now);
            book = this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(info.lastInsertRowid);
        }
        return book;
    }

    /** Moves a complete embedded map out of imported Location text; ordinary text is untouched. */
    #splitImportedMap(parts, rawEntry, category) {
        if (normalizePrefix(categoryForEntry(rawEntry, category)) !== 'LOC' || !MAP_SECTION_HINT.test(parts.content)) return null;
        const split = splitEmbeddedMap(parts.content, parts.label, parts.extra);
        if (!split.map) return null;
        parts.content = split.content;
        parts.extra = split.extra;
        return split.map;
    }

    /** Only Location entries own maps; an omitted ledger keeps the stored operation IDs. */
    #writeMapOperation(row, document, operationIds, hosting = null) {
        if (String(row.category) !== 'LOC') throw new TypeError('Only a Location entry can own a map.');
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
            throw new TypeError('A map document object is required.');
        }
        const ledger = operationIds === undefined
            ? readStoredMap(this.database, row.id)?.operationIds || []
            : operationIds;
        if (!Array.isArray(ledger) || ledger.length > 100) throw new TypeError('The map operation ledger must be a bounded list.');
        return writeStoredMap(this.database, row.id, document, ledger, hosting);
    }

    #assertNoSiblingDuplicate(bookId, parentId, label, excludeEntryId = null) {
        const duplicate = this.database.prepare(`SELECT public_id FROM entries
            WHERE lorebook_id = ? AND coalesce(parent_id, -1) = ? AND normalized_label = ?
            ${excludeEntryId == null ? '' : 'AND id <> ?'} LIMIT 1`)
            .get(...(excludeEntryId == null
                ? [bookId, parentId ?? -1, normalize(label)]
                : [bookId, parentId ?? -1, normalize(label), excludeEntryId]));
        if (duplicate) throw new TypeError(`An entry named "${label}" already exists as ${duplicate.public_id}.`);
    }

    #getEntryRow(id) {
        const row = this.database.prepare('SELECT * FROM entries WHERE public_id = ? COLLATE NOCASE').get(id);
        if (!row) throw new LorebookNotFoundError(id);
        return row;
    }

    #nextUid(bookId) {
        return Number(this.database.prepare('SELECT coalesce(max(uid), -1) + 1 AS uid FROM entries WHERE lorebook_id = ?').get(bookId).uid);
    }

    #insertEntry(bookId, uid, entry, explicitCategory, now, managed = false, parentId = null, explicitRole = null) {
        const parts = splitEntryData(entry, uid);
        const category = categoryForEntry(entry, explicitCategory);
        const role = roleForExtra(parts.extra, explicitRole);
        const resolvedParentId = parentId == null ? null : Number(parentId);
        if (resolvedParentId != null && category !== 'LOC') {
            throw new TypeError('Only Location entries can have a parent location.');
        }
        if (managed) this.#assertNoSiblingDuplicate(bookId, resolvedParentId, parts.label);
        const requestedId = stableIdFromExtra(parts.extra);
        const requestedMatch = requestedId?.match(PUBLIC_ID_PATTERN);
        let numericId = requestedMatch ? Number(requestedMatch[2]) : null;
        let prefix = requestedMatch ? requestedMatch[1] : category;
        if (numericId) {
            const allocated = loreEntryHighWater(this.database);
            const collision = this.database.prepare('SELECT 1 FROM entries WHERE id = ? OR public_id = ? COLLATE NOCASE').get(numericId, requestedId);
            if (collision || numericId <= allocated) {
                numericId = null;
                prefix = category;
            }
        }
        numericId = reserveLoreEntryIds(this.database, 1, numericId)[0];
        const publicId = requestedId && Number(requestedMatch?.[2]) === numericId ? requestedId : `${normalizePrefix(prefix)}:${numericId}`;
        this.database.prepare(`INSERT INTO entries(id, public_id, id_prefix, lorebook_id, uid, category, role,
            label, normalized_label, parent_id, content, extra_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(numericId, publicId, normalizePrefix(prefix), bookId, uid, category, role, parts.label, normalize(parts.label),
                resolvedParentId, parts.content, json(withStableId(parts.extra, publicId)), now, now);
        this.#replaceKeywords(numericId, parts.primary, parts.secondary);
        return this.database.prepare('SELECT * FROM entries WHERE id = ?').get(numericId);
    }

    #replaceKeywords(entryId, primary, secondary) {
        this.database.prepare('DELETE FROM entry_keywords WHERE entry_id = ?').run(entryId);
        const insert = this.database.prepare(`INSERT INTO entry_keywords(entry_id, kind, ordinal, value, normalized_value)
            VALUES (?, ?, ?, ?, ?)`);
        for (const [kind, values] of [[0, primary], [1, secondary]]) {
            const list = Array.isArray(values) ? values : [];
            for (const [ordinal, value] of list.entries()) insert.run(entryId, kind, ordinal, String(value), normalize(value));
        }
    }

    #touchBooks(bookIds, now) {
        for (const bookId of bookIds) {
            this.database.prepare(`UPDATE lorebooks SET revision = revision + 1, projection_dirty = 1,
                updated_at = ? WHERE id = ?`).run(now, bookId);
        }
    }

    #resolveBookIds(scopeId, bookNames) {
        const ids = new Set();
        if (scopeId) {
            for (const row of this.database.prepare('SELECT lorebook_id AS id FROM scope_books WHERE scope_id = ?').all(String(scopeId))) {
                ids.add(Number(row.id));
            }
        }
        const names = Array.isArray(bookNames) ? bookNames.map(String).filter(Boolean) : [];
        if (names.length) {
            const placeholders = names.map(() => '?').join(',');
            for (const row of this.database.prepare(`SELECT id FROM lorebooks WHERE name COLLATE NOCASE IN (${placeholders})`).all(...names)) {
                ids.add(Number(row.id));
            }
        }
        return [...ids];
    }

    #renderBook(bookId, existingBook = null) {
        const book = existingBook || this.database.prepare('SELECT * FROM lorebooks WHERE id = ?').get(bookId);
        if (!book) return null;
        const metadata = JSON.parse(book.metadata_json || '{}');
        const rows = this.database.prepare('SELECT * FROM entries WHERE lorebook_id = ? ORDER BY uid').all(bookId);
        const keywordStatement = this.database.prepare('SELECT kind, ordinal, value FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal');
        const entries = {};
        for (const row of rows) entries[row.uid] = publicEntry(row, keywordStatement.all(row.id));
        return { ...metadata, entries };
    }

}

export { STABLE_ID_EXTENSION, checksum as checksumLorebookProjection, safeBookFilename };

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { constants as sqliteConstants, DatabaseSync } from 'node:sqlite';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import {
    ChatLoadTokenError,
    ChatMutationReuseError,
    ChatNotFoundError,
    ChatRevisionConflictError,
    ChatStateError,
} from './errors.js';
import { UserStateRedoLog } from './redo-log.js';
import { userStateDatabasePath } from '../user-state/paths.js';
import { registerRecoveryLog, unregisterRecoveryLog } from '../user-state/recovery-log-registry.js';
import { ensureMultihogSchema } from '../multihog/schema.js';

const RECEIPT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_LIMIT = 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECOVERY_TABLES = Object.freeze([
    'entry_keywords', 'entries', 'scope_books', 'scope_state', 'lore_change_sets', 'mutation_receipts',
    'chat_messages', 'chat_stream_drafts', 'chat_owner_state', 'chats', 'chat_owners',
    'documents', 'campaign_history', 'campaign_redo', 'history_blobs', 'write_receipts',
    'lorebooks', 'projection_tombstones',
    'chat_projection_tombstones', 'chat_migration_issues', 'chat_migration_manifests',
    'chat_mutation_receipts', 'user_commit_ledger',
    'multihog_generation_runs', 'multihog_generation_jobs', 'multihog_message_variants',
    'multihog_variant_selection', 'multihog_variant_effect_sets', 'multihog_stale_waivers',
    'multihog_lifecycle_events', 'multihog_components', 'multihog_mutation_receipts',
]);

function json(value) {
    return JSON.stringify(value ?? null);
}

function parse(value, fallback = null) {
    try { return JSON.parse(value); } catch { return fallback; }
}

function checksum(value) {
    return crypto.createHash('sha256').update(typeof value === 'string' ? value : json(value)).digest('hex');
}

function normalizeName(value) {
    return String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
}

function safeProjectionSegment(value) {
    return sanitize(String(value || '')).trim() || 'unassigned';
}

function directoryBytes(directory) {
    if (!fs.existsSync(directory)) return 0;
    return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, item) => {
        const target = path.join(directory, item.name);
        return total + (item.isDirectory() && !item.isSymbolicLink()
            ? directoryBytes(target) : item.isFile() ? fs.statSync(target).size : 0);
    }, 0);
}

function messageSearchText(payload) {
    return [payload?.name, payload?.mes, payload?.extra?.reasoning]
        .filter(value => typeof value === 'string').join('\n');
}

function campaignPrefix(value) {
    return String(value || '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function remapLoreReferences(value, bookMap, entryMap) {
    if (Array.isArray(value)) return value.map(item => remapLoreReferences(item, bookMap, entryMap));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [
            remapLoreReferences(key, bookMap, entryMap), remapLoreReferences(item, bookMap, entryMap),
        ]));
    }
    if (typeof value !== 'string') return value;
    if (entryMap[value]) return entryMap[value];
    if (bookMap[value]) return bookMap[value];
    const separator = value.indexOf('::');
    if (separator > 0 && bookMap[value.slice(0, separator)]) {
        return `${bookMap[value.slice(0, separator)]}${value.slice(separator)}`;
    }
    return value;
}

function publicMessage(row) {
    const payload = parse(row.payload_json, {});
    return { ...payload, message_id: row.message_id };
}

export class ChatStateRepository {
    constructor(directories, options = {}) {
        this.directories = directories;
        this.userRoot = directories.root;
        this.databasePath = options.databasePath || userStateDatabasePath(this.userRoot);
        this.testHooks = options.testHooks || {};
        this.tokenSecret = null;
        this.projectionError = null;
        this.database = new DatabaseSync(this.databasePath, {
            allowExtension: false,
            enableForeignKeyConstraints: true,
            timeout: 5000,
        });
        try {
            this.database.enableDefensive(true);
            this.database.exec('PRAGMA auto_vacuum = INCREMENTAL');
            this.database.exec('PRAGMA journal_mode = WAL');
            this.database.exec('PRAGMA synchronous = FULL');
            this.database.exec('PRAGMA foreign_keys = ON');
            this.database.exec('PRAGMA recursive_triggers = ON');
            this.database.exec('PRAGMA busy_timeout = 5000');
            this.database.exec('PRAGMA wal_autocheckpoint = 256');
            this.database.exec('PRAGMA journal_size_limit = 33554432');
            this.#migrateSchema();
            this.#backfillMessageVariants();
            let tokenSecret = this.database.prepare("SELECT value FROM app_metadata WHERE key = 'chat-load-token-secret'").get()?.value;
            if (!/^[0-9a-f]{64}$/i.test(String(tokenSecret || ''))) {
                tokenSecret = crypto.randomBytes(32).toString('hex');
                this.database.prepare("INSERT INTO app_metadata(key, value) VALUES ('chat-load-token-secret', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
                    .run(tokenSecret);
            }
            this.tokenSecret = Buffer.from(tokenSecret, 'hex');
            const ledgerFloor = Number(this.database.prepare('SELECT coalesce(max(sequence), 0) AS sequence FROM user_commit_ledger').get().sequence);
            this.redo = new UserStateRedoLog(this.userRoot, ledgerFloor);
            registerRecoveryLog(this.userRoot, this.redo);
            this.#replayCommittedRecoveryChangesets();
            this.assertHealthy();
            if (options.importExisting !== false) this.#importLegacyChats();
            this.repairSearchIndexIfNeeded();
            if (options.reconcileProjections !== false) this.reconcileProjections();
        } catch (error) {
            unregisterRecoveryLog(this.userRoot, this.redo);
            try { this.database.close(); } catch { /* already closed */ }
            throw error;
        }
    }

    close() {
        unregisterRecoveryLog(this.userRoot, this.redo);
        this.database.close();
    }

    #migrateSchema() {
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS chat_owners (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL CHECK (kind IN ('character', 'group', 'orphan')),
                external_key TEXT NOT NULL COLLATE NOCASE,
                aliases_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases_json)),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE (kind, external_key)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL REFERENCES chat_owners(id),
                kind TEXT NOT NULL CHECK (kind IN ('character', 'group')),
                display_name TEXT NOT NULL,
                normalized_name TEXT NOT NULL,
                metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                parent_chat_id TEXT REFERENCES chats(id),
                branch_message_id TEXT,
                projection_dirty INTEGER NOT NULL DEFAULT 1 CHECK (projection_dirty IN (0, 1)),
                projected_revision INTEGER NOT NULL DEFAULT 0 CHECK (projected_revision >= 0),
                projection_checksum TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                deleted_at INTEGER
            ) STRICT;
            CREATE UNIQUE INDEX IF NOT EXISTS chats_live_owner_name
                ON chats(owner_id, normalized_name) WHERE deleted_at IS NULL;
            CREATE INDEX IF NOT EXISTS chats_owner_updated ON chats(owner_id, deleted_at, updated_at DESC);
            CREATE TABLE IF NOT EXISTS chat_owner_state (
                owner_id TEXT PRIMARY KEY REFERENCES chat_owners(id) ON DELETE CASCADE,
                current_chat_id TEXT REFERENCES chats(id),
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                updated_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chat_messages (
                row_id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL UNIQUE,
                chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
                payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
                payload_checksum TEXT NOT NULL,
                search_text TEXT NOT NULL DEFAULT '',
                speaker TEXT NOT NULL DEFAULT '',
                revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE (chat_id, ordinal)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(chat_id, ordinal);
            CREATE TABLE IF NOT EXISTS chat_stream_drafts (
                draft_id TEXT PRIMARY KEY,
                chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                message_id TEXT NOT NULL,
                mode TEXT NOT NULL CHECK (mode IN ('append', 'replace', 'swipe', 'continue')),
                payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
                draft_revision INTEGER NOT NULL DEFAULT 1 CHECK (draft_revision > 0),
                base_chat_revision INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE (chat_id, message_id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chat_mutation_receipts (
                mutation_id TEXT PRIMARY KEY,
                chat_id TEXT,
                request_checksum TEXT NOT NULL,
                response_json TEXT NOT NULL CHECK (json_valid(response_json)),
                commit_sequence INTEGER NOT NULL,
                committed_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS chat_receipts_time ON chat_mutation_receipts(committed_at);
            CREATE TABLE IF NOT EXISTS user_commit_ledger (
                sequence INTEGER PRIMARY KEY,
                mutation_id TEXT NOT NULL UNIQUE,
                domain TEXT NOT NULL,
                request_checksum TEXT NOT NULL,
                result_checksum TEXT NOT NULL,
                committed_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chat_projection_tombstones (
                projection_path TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chat_migration_issues (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_path TEXT NOT NULL,
                line_number INTEGER,
                raw_text TEXT,
                issue TEXT NOT NULL,
                created_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS chat_migration_manifests (
                source_path TEXT PRIMARY KEY,
                source_checksum TEXT NOT NULL,
                source_bytes INTEGER NOT NULL,
                line_count INTEGER NOT NULL,
                message_count INTEGER NOT NULL,
                issue_count INTEGER NOT NULL,
                chat_id TEXT NOT NULL,
                imported_at INTEGER NOT NULL
            ) STRICT;
            CREATE VIRTUAL TABLE IF NOT EXISTS chat_message_fts USING fts5(
                search_text,
                speaker,
                content=chat_messages,
                content_rowid=row_id,
                tokenize='unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_insert AFTER INSERT ON chat_messages BEGIN
                INSERT INTO chat_message_fts(rowid, search_text, speaker)
                VALUES (new.row_id, new.search_text, new.speaker);
            END;
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_delete AFTER DELETE ON chat_messages BEGIN
                INSERT INTO chat_message_fts(chat_message_fts, rowid, search_text, speaker)
                VALUES ('delete', old.row_id, old.search_text, old.speaker);
            END;
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_update
            AFTER UPDATE OF search_text, speaker ON chat_messages BEGIN
                INSERT INTO chat_message_fts(chat_message_fts, rowid, search_text, speaker)
                VALUES ('delete', old.row_id, old.search_text, old.speaker);
                INSERT INTO chat_message_fts(rowid, search_text, speaker)
                VALUES (new.row_id, new.search_text, new.speaker);
            END;
            CREATE VIEW IF NOT EXISTS campaign_documents AS
                SELECT document_key AS chat_id, revision, payload, checksum, mutation_id, updated_at
                FROM documents WHERE document_type = 'multihog-campaign';
            INSERT INTO app_metadata(key, value) VALUES ('chat-schema-version', '1')
                ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        `);
        ensureMultihogSchema(this.database);
    }

    #backfillMessageVariants() {
        const missing = this.database.prepare(`SELECT m.message_id, m.chat_id, m.payload_json, m.payload_checksum,
            m.created_at FROM chat_messages m LEFT JOIN multihog_variant_selection s ON s.message_id = m.message_id
            WHERE s.message_id IS NULL ORDER BY m.row_id`).all();
        if (!missing.length) return;
        this.database.exec('BEGIN IMMEDIATE');
        try {
            for (const row of missing) {
                const variantId = crypto.randomUUID();
                this.database.prepare(`INSERT INTO multihog_message_variants(
                    id, chat_id, message_id, payload_json, checksum, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)`).run(variantId, row.chat_id, row.message_id,
                    row.payload_json, row.payload_checksum, Number(row.created_at));
                this.database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
                    VALUES (?, ?, 1, ?)`).run(row.message_id, variantId, Date.now());
            }
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    assertHealthy() {
        const failures = this.database.prepare('PRAGMA quick_check').all()
            .filter(row => Object.values(row)[0] !== 'ok');
        if (failures.length) throw new ChatStateError(`SQLite quick_check failed: ${JSON.stringify(failures)}`, 'DATABASE_CORRUPT', 503);
    }

    repairSearchIndexIfNeeded() {
        const indexed = Number(this.database.prepare('SELECT count(*) AS count FROM chat_message_fts').get().count);
        const current = Number(this.database.prepare('SELECT count(*) AS count FROM chat_messages').get().count);
        let valid = indexed === current;
        if (valid) {
            try { this.database.exec("INSERT INTO chat_message_fts(chat_message_fts, rank) VALUES ('integrity-check', 1)"); }
            catch { valid = false; }
        }
        if (!valid) this.database.exec("INSERT INTO chat_message_fts(chat_message_fts) VALUES ('rebuild')");
        return !valid;
    }

    rebuildSearchIndex() {
        this.database.exec("INSERT INTO chat_message_fts(chat_message_fts) VALUES ('rebuild')");
        this.repairSearchIndexIfNeeded();
        return { rebuilt: true };
    }

    #getOrCreateOwner(kind, externalKey) {
        const normalizedKind = ['character', 'group'].includes(kind) ? kind : 'orphan';
        const key = String(externalKey || 'unassigned');
        const existing = this.database.prepare('SELECT * FROM chat_owners WHERE kind = ? AND external_key = ?')
            .get(normalizedKind, key);
        if (existing) return existing;
        const id = crypto.randomUUID();
        const now = Date.now();
        this.database.prepare(`INSERT INTO chat_owners(id, kind, external_key, aliases_json, created_at, updated_at)
            VALUES (?, ?, ?, '[]', ?, ?)`).run(id, normalizedKind, key, now, now);
        return this.database.prepare('SELECT * FROM chat_owners WHERE id = ?').get(id);
    }

    resolveOwner(kind, externalKey) {
        return this.database.prepare('SELECT * FROM chat_owners WHERE kind = ? AND external_key = ?')
            .get(kind, String(externalKey || '')) || null;
    }

    renameOwner({ kind, oldKey, newKey, mutationId }) {
        const sourceKey = String(oldKey || '');
        const targetKey = String(newKey || '');
        if (!sourceKey || !targetKey) throw new ChatStateError('Both owner aliases are required.', 'INVALID_OWNER_ALIAS', 400);
        const affected = this.listChats({ kind, ownerKey: sourceKey }).map(item => item.chatId);
        const oldPaths = affected.map(id => this.#projectionPath(this.#chatRow(id)));
        const response = this.#mutation({ mutationId, payload: { action: 'owner.rename', kind, oldKey: sourceKey, newKey: targetKey }, apply: () => {
            const owner = this.resolveOwner(kind, sourceKey);
            if (!owner) return { renamed: false, chatIds: [] };
            const conflict = this.resolveOwner(kind, targetKey);
            if (conflict && conflict.id !== owner.id) throw new ChatStateError('The new owner alias already exists.', 'OWNER_ALIAS_CONFLICT', 409);
            const aliases = [...new Set([...parse(owner.aliases_json, []), sourceKey])];
            const now = Date.now();
            this.database.prepare('UPDATE chat_owners SET external_key = ?, aliases_json = ?, updated_at = ? WHERE id = ?')
                .run(targetKey, json(aliases), now, owner.id);
            this.database.prepare('UPDATE chats SET projection_dirty = 1, updated_at = ? WHERE owner_id = ? AND deleted_at IS NULL')
                .run(now, owner.id);
            for (const projectionPath of oldPaths) {
                this.database.prepare('INSERT OR REPLACE INTO chat_projection_tombstones(projection_path, created_at) VALUES (?, ?)')
                    .run(projectionPath, now);
            }
            return { renamed: true, ownerId: owner.id, chatIds: affected };
        } });
        this.#processProjectionTombstones();
        for (const chatId of affected) this.#projectSafely(chatId);
        return response;
    }

    deleteOwnerChats({ kind, ownerKey, mutationId }) {
        const key = String(ownerKey || '');
        const rows = this.listChats({ kind, ownerKey: key });
        const paths = rows.map(item => this.#projectionPath(this.#chatRow(item.chatId)));
        const response = this.#mutation({ mutationId, payload: { action: 'owner.delete-chats', kind, ownerKey: key }, apply: () => {
            const owner = this.resolveOwner(kind, key);
            if (!owner) return { deleted: 0, chatIds: [] };
            const now = Date.now();
            this.database.prepare(`UPDATE chats SET deleted_at = ?, revision = revision + 1,
                projection_dirty = 1, updated_at = ? WHERE owner_id = ? AND deleted_at IS NULL`).run(now, now, owner.id);
            this.database.prepare(`UPDATE chat_owner_state SET current_chat_id = NULL,
                revision = revision + 1, updated_at = ? WHERE owner_id = ?`).run(now, owner.id);
            for (const projectionPath of paths) {
                this.database.prepare('INSERT OR REPLACE INTO chat_projection_tombstones(projection_path, created_at) VALUES (?, ?)')
                    .run(projectionPath, now);
            }
            return { deleted: rows.length, chatIds: rows.map(item => item.chatId) };
        } });
        this.#processProjectionTombstones();
        return response;
    }

    #loadToken(chatId, revision) {
        const payload = Buffer.from(json({ chatId, revision, nonce: crypto.randomUUID() })).toString('base64url');
        const signature = crypto.createHmac('sha256', this.tokenSecret).update(payload).digest('base64url');
        return `${payload}.${signature}`;
    }

    #verifyLoadToken(token, chatId, revision) {
        if (typeof token !== 'string') throw new ChatLoadTokenError();
        const [payload, supplied] = token.split('.');
        if (!payload || !supplied) throw new ChatLoadTokenError();
        const expected = crypto.createHmac('sha256', this.tokenSecret).update(payload).digest('base64url');
        const a = Buffer.from(supplied);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ChatLoadTokenError();
        const decoded = parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (decoded?.chatId !== chatId || Number(decoded?.revision) !== Number(revision)) throw new ChatLoadTokenError();
    }

    #chatRow(chatId, includeDeleted = false) {
        const row = this.database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_key
            FROM chats c JOIN chat_owners o ON o.id = c.owner_id
            WHERE c.id = ? ${includeDeleted ? '' : 'AND c.deleted_at IS NULL'}`).get(chatId);
        if (!row) throw new ChatNotFoundError(chatId);
        return row;
    }

    #resultForRow(row, includeMessages = true) {
        const messages = includeMessages ? this.database.prepare(`SELECT message_id, ordinal, payload_json
            FROM chat_messages WHERE chat_id = ? ORDER BY ordinal`).all(row.id).map(publicMessage) : undefined;
        const drafts = includeMessages ? this.database.prepare(`SELECT draft_id AS draftId, message_id AS messageId, mode,
            payload_json AS payloadJson, draft_revision AS revision, base_chat_revision AS baseChatRevision
            FROM chat_stream_drafts WHERE chat_id = ? ORDER BY updated_at`).all(row.id)
            .map(item => ({ ...item, payload: parse(item.payloadJson, {}), payloadJson: undefined })) : undefined;
        return {
            chatId: row.id,
            name: row.display_name,
            kind: row.kind,
            owner: { id: row.owner_id, kind: row.owner_kind, key: row.owner_key },
            metadata: parse(row.metadata_json, {}),
            revision: Number(row.revision),
            parentChatId: row.parent_chat_id,
            branchMessageId: row.branch_message_id,
            deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
            messages,
            drafts,
            loadToken: this.#loadToken(row.id, Number(row.revision)),
        };
    }

    getChat(chatId, options = {}) {
        return this.#resultForRow(this.#chatRow(String(chatId || ''), options.includeDeleted === true));
    }

    findChat(kind, ownerKey, name) {
        const row = this.database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_key
            FROM chats c JOIN chat_owners o ON o.id = c.owner_id
            WHERE o.kind = ? AND o.external_key = ? AND c.normalized_name = ? AND c.deleted_at IS NULL`)
            .get(kind, String(ownerKey || ''), normalizeName(name));
        return row ? this.#resultForRow(row) : null;
    }

    findAnyChatByName(kind, name) {
        const rows = this.database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_key
            FROM chats c JOIN chat_owners o ON o.id = c.owner_id
            WHERE o.kind = ? AND c.normalized_name = ? AND c.deleted_at IS NULL`).all(kind, normalizeName(name));
        return rows.length === 1 ? this.#resultForRow(rows[0]) : null;
    }

    listChats({ kind, ownerKey, includeDeleted = false } = {}) {
        const clauses = [];
        const values = [];
        if (kind) { clauses.push('o.kind = ?'); values.push(kind); }
        if (ownerKey) { clauses.push('o.external_key = ?'); values.push(String(ownerKey)); }
        if (!includeDeleted) clauses.push('c.deleted_at IS NULL');
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        return this.database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_key,
            CASE WHEN os.current_chat_id = c.id THEN 1 ELSE 0 END AS is_current,
            (SELECT count(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count
            FROM chats c JOIN chat_owners o ON o.id = c.owner_id
            LEFT JOIN chat_owner_state os ON os.owner_id = o.id ${where}
            ORDER BY is_current DESC, c.updated_at DESC`).all(...values).map(row => ({
            chatId: row.id,
            name: row.display_name,
            kind: row.kind,
            owner: { id: row.owner_id, kind: row.owner_kind, key: row.owner_key },
            revision: Number(row.revision),
            messageCount: Number(row.message_count),
            deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
            updatedAt: Number(row.updated_at),
            current: Boolean(row.is_current),
            loadToken: this.#loadToken(row.id, Number(row.revision)),
        }));
    }

    selectChat({ chatId, expectedRevision, loadToken, mutationId }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        return this.#mutation({ mutationId, chatId: id,
            payload: { action: 'chat.select', chatId: id, expectedRevision }, apply: () => {
                const row = this.#chatRow(id);
                if (Number(row.revision) !== expectedRevision) {
                    throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
                }
                const now = Date.now();
                this.database.prepare(`INSERT INTO chat_owner_state(owner_id, current_chat_id, revision, updated_at)
                    VALUES (?, ?, 1, ?) ON CONFLICT(owner_id) DO UPDATE SET current_chat_id = excluded.current_chat_id,
                    revision = chat_owner_state.revision + 1, updated_at = excluded.updated_at`).run(row.owner_id, id, now);
                return { chatId: id, selected: true };
            } });
    }

    #receipt(mutationId, requestChecksum) {
        const receipt = this.database.prepare('SELECT * FROM chat_mutation_receipts WHERE mutation_id = ?').get(mutationId);
        if (!receipt) return null;
        if (receipt.request_checksum !== requestChecksum) throw new ChatMutationReuseError();
        if (!this.redo.hasCommit(receipt.commit_sequence, mutationId)) {
            this.redo.commit(receipt.commit_sequence, mutationId, checksum(receipt.response_json));
        }
        return parse(receipt.response_json, {});
    }

    #pruneReceipts() {
        this.database.prepare('DELETE FROM chat_mutation_receipts WHERE committed_at < ?').run(Date.now() - RECEIPT_AGE_MS);
        this.database.prepare(`DELETE FROM chat_mutation_receipts WHERE mutation_id IN (
            SELECT mutation_id FROM chat_mutation_receipts ORDER BY committed_at DESC LIMIT -1 OFFSET ?
        )`).run(RECEIPT_LIMIT);
    }

    #mutation({ mutationId, chatId = null, payload, apply }) {
        if (!mutationId) throw new ChatStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const requestChecksum = checksum(payload);
        const prior = this.#receipt(mutationId, requestChecksum);
        if (prior) return prior;
        const sequence = this.redo.reserveSequence();
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = RECOVERY_TABLES.map(table => ({ table, session: this.database.createSession({ table }) }));
        let response;
        try {
            response = apply(sequence);
            const responseJson = json(response);
            const resultChecksum = checksum(responseJson);
            const now = Date.now();
            this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                result_checksum, committed_at) VALUES (?, ?, 'chat', ?, ?, ?)`)
                .run(sequence, mutationId, requestChecksum, resultChecksum, now);
            this.database.prepare(`INSERT INTO chat_mutation_receipts(mutation_id, chat_id, request_checksum,
                response_json, commit_sequence, committed_at) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(mutationId, chatId, requestChecksum, responseJson, sequence, now);
            this.#pruneReceipts();
            const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                .filter(item => item.data.length > 0);
            this.testHooks.beforeRedo?.();
            this.redo.prepare(sequence, mutationId, requestChecksum, changesets);
            this.testHooks.afterRedo?.();
            this.testHooks.beforeCommit?.();
            this.database.exec('COMMIT');
            this.testHooks.afterCommit?.();
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        } finally {
            for (const item of sessions) item.session.close();
        }
        this.redo.commit(sequence, mutationId, checksum(json(response)));
        return response;
    }

    #replayCommittedRecoveryChangesets() {
        this.database.enableDefensive(false);
        this.database.exec('PRAGMA foreign_keys = OFF');
        try {
            for (const frame of this.redo.committedChangesets()) {
                const ledger = this.database.prepare('SELECT mutation_id FROM user_commit_ledger WHERE sequence = ?').get(frame.sequence);
                if (ledger) {
                    if (ledger.mutation_id !== frame.mutationId) {
                        throw new ChatStateError(`Recovery sequence ${frame.sequence} conflicts with the database ledger.`,
                            'RECOVERY_LEDGER_CONFLICT', 503);
                    }
                    continue;
                }
                this.database.exec('BEGIN IMMEDIATE');
                try {
                    for (const changeset of frame.changesets) {
                        try {
                            const applied = this.database.applyChangeset(changeset.data, {
                                onConflict: () => sqliteConstants.SQLITE_CHANGESET_ABORT,
                            });
                            if (!applied) throw new Error('SQLite rejected the changeset.');
                        } catch (error) {
                            throw new Error(`${changeset.table}: ${error.message}`);
                        }
                    }
                    this.database.exec('COMMIT');
                } catch (error) {
                    this.database.exec('ROLLBACK');
                    throw new ChatStateError(`Could not replay acknowledged recovery change ${frame.sequence}: ${error.message}`,
                        'RECOVERY_REPLAY_FAILED', 503);
                }
            }
            const violations = this.database.prepare('PRAGMA foreign_key_check').all();
            if (violations.length) throw new ChatStateError('Recovered changes violate database relationships.',
                'RECOVERY_FOREIGN_KEY_FAILED', 503, { violations });
        } finally {
            this.database.exec('PRAGMA foreign_keys = ON');
            this.database.enableDefensive(true);
        }
        for (const row of this.database.prepare(`SELECT sequence, mutation_id, result_checksum
            FROM user_commit_ledger WHERE domain = 'chat' ORDER BY sequence`).all()) {
            if (!this.redo.hasCommit(row.sequence, row.mutation_id)) {
                this.redo.commit(row.sequence, row.mutation_id, row.result_checksum);
            }
        }
    }

    createChat({ chatId: requestedChatId, kind, ownerKey, name, metadata = {}, messages = [], mutationId,
        parentChatId = null, branchMessageId = null }) {
        const chatId = UUID_PATTERN.test(requestedChatId) ? requestedChatId : crypto.randomUUID();
        const requestMessages = Array.isArray(messages) ? messages : [];
        const prepared = requestMessages.map((payload, ordinal) => ({
            messageId: UUID_PATTERN.test(payload?.message_id) ? payload.message_id : crypto.randomUUID(),
            ordinal,
            payload: { ...payload, message_id: undefined },
        }));
        // Hash only client input. Server-allocated message IDs must not cause a
        // byte-for-byte retry of the same create mutation to look different.
        const payload = { action: 'chat.create', chatId, kind, ownerKey, name, metadata,
            messages: requestMessages, parentChatId, branchMessageId };
        const response = this.#mutation({ mutationId, chatId, payload, apply: () => {
            const owner = this.#getOrCreateOwner(kind, ownerKey);
            const now = Date.now();
            try {
                this.database.prepare(`INSERT INTO chats(id, owner_id, kind, display_name, normalized_name, metadata_json,
                    revision, parent_chat_id, branch_message_id, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
                    .run(chatId, owner.id, kind, String(name || '').trim(), normalizeName(name), json(metadata),
                        parentChatId, branchMessageId, now, now);
            } catch (error) {
                if (String(error.message).includes('UNIQUE')) {
                    throw new ChatStateError('A chat with this name already exists for this owner.', 'CHAT_NAME_CONFLICT', 409);
                }
                throw error;
            }
            for (const item of prepared) this.#insertMessage(chatId, item.messageId, item.ordinal, item.payload, now);
            this.database.prepare(`INSERT INTO chat_owner_state(owner_id, current_chat_id, revision, updated_at)
                VALUES (?, ?, 1, ?) ON CONFLICT(owner_id) DO UPDATE SET current_chat_id = excluded.current_chat_id,
                revision = chat_owner_state.revision + 1, updated_at = excluded.updated_at`).run(owner.id, chatId, now);
            return { chatId, revision: 1, name: String(name || '').trim(), createdMessageIds: prepared.map(x => x.messageId) };
        } });
        this.#projectSafely(chatId);
        return { ...response, ...this.#loadResponseIdentity(response.chatId, response.revision) };
    }

    #loadResponseIdentity(chatId, revision) {
        return { loadToken: this.#loadToken(chatId, revision) };
    }

    #insertMessage(chatId, messageId, ordinal, payload, now = Date.now()) {
        const clean = { ...payload };
        delete clean.message_id;
        const serialized = json(clean);
        this.database.prepare(`INSERT INTO chat_messages(message_id, chat_id, ordinal, payload_json, payload_checksum,
            search_text, speaker, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
            .run(messageId, chatId, ordinal, serialized, checksum(serialized), messageSearchText(clean),
                String(clean.name || ''), now, now);
        this.#insertVariant(chatId, messageId, serialized, now);
    }

    #insertVariant(chatId, messageId, serializedPayload, now = Date.now(), sourceRunId = null) {
        const payloadChecksum = checksum(serializedPayload);
        const existing = this.database.prepare(`SELECT id FROM multihog_message_variants
            WHERE message_id = ? AND checksum = ?`).get(messageId, payloadChecksum);
        const variantId = existing?.id || crypto.randomUUID();
        if (!existing) {
            this.database.prepare(`INSERT INTO multihog_message_variants(
                id, chat_id, message_id, source_run_id, payload_json, checksum, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(variantId, chatId, messageId, sourceRunId,
                serializedPayload, payloadChecksum, now);
        }
        this.database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
            VALUES (?, ?, 1, ?) ON CONFLICT(message_id) DO UPDATE SET variant_id = excluded.variant_id,
                revision = multihog_variant_selection.revision + 1, selected_at = excluded.selected_at`)
            .run(messageId, variantId, now);
        return variantId;
    }

    #replaceMessage(chatId, messageId, payload, now) {
        const clean = { ...payload };
        delete clean.message_id;
        const serialized = json(clean);
        const result = this.database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?,
            search_text = ?, speaker = ?, revision = revision + 1, updated_at = ?
            WHERE chat_id = ? AND message_id = ?`)
            .run(serialized, checksum(serialized), messageSearchText(clean), String(clean.name || ''), now, chatId, messageId);
        if (!result.changes) throw new ChatStateError(`Message not found: ${messageId}`, 'MESSAGE_NOT_FOUND', 404);
        this.#insertVariant(chatId, messageId, serialized, now);
    }

    #parkMessageOrdinals(chatId, finalCount = 0) {
        const range = this.database.prepare(`SELECT count(*) AS count, coalesce(max(ordinal), -1) AS max_ordinal
            FROM chat_messages WHERE chat_id = ?`).get(chatId);
        if (!Number(range.count)) return;
        const offset = Math.max(Number(range.max_ordinal), finalCount - 1) + 1;
        this.database.prepare('UPDATE chat_messages SET ordinal = ordinal + ? WHERE chat_id = ?').run(offset, chatId);
    }

    #reorder(chatId, orderedIds) {
        const current = this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ? ORDER BY ordinal')
            .all(chatId).map(row => row.message_id);
        if (orderedIds.length !== current.length || new Set(orderedIds).size !== current.length
            || current.some(id => !orderedIds.includes(id))) {
            throw new ChatStateError('Reorder must contain every current message ID exactly once.', 'INVALID_REORDER', 400);
        }
        this.#parkMessageOrdinals(chatId, orderedIds.length);
        const update = this.database.prepare('UPDATE chat_messages SET ordinal = ? WHERE chat_id = ? AND message_id = ?');
        orderedIds.forEach((id, ordinal) => update.run(ordinal, chatId, id));
    }

    commitChat({ chatId, expectedRevision, mutationId, loadToken, operations }) {
        const id = String(chatId || '');
        if (!Number.isInteger(expectedRevision) || !Array.isArray(operations) || !operations.length) {
            throw new ChatStateError('A revision and non-empty operations list are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const payload = { action: 'chat.commit', chatId: id, expectedRevision, operations };
        const response = this.#mutation({ mutationId, chatId: id, payload, apply: () => {
            const row = this.#chatRow(id);
            if (Number(row.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
            const now = Date.now();
            const createdMessageIds = {};
            for (const operation of operations) {
                switch (operation?.type) {
                    case 'metadata.patch': {
                        const current = parse(this.database.prepare('SELECT metadata_json FROM chats WHERE id = ?').get(id).metadata_json, {});
                        const next = { ...current, ...(operation.patch || {}) };
                        this.database.prepare('UPDATE chats SET metadata_json = ? WHERE id = ?').run(json(next), id);
                        break;
                    }
                    case 'message.append': {
                        const messageId = UUID_PATTERN.test(operation.messageId) ? operation.messageId : crypto.randomUUID();
                        const ordinal = Number(this.database.prepare('SELECT coalesce(max(ordinal), -1) + 1 AS ordinal FROM chat_messages WHERE chat_id = ?').get(id).ordinal);
                        this.#insertMessage(id, messageId, ordinal, operation.payload || {}, now);
                        if (operation.clientId) createdMessageIds[operation.clientId] = messageId;
                        break;
                    }
                    case 'message.replace':
                        this.#replaceMessage(id, String(operation.messageId || ''), operation.payload || {}, now);
                        break;
                    case 'message.delete': {
                        const result = this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND message_id = ?')
                            .run(id, String(operation.messageId || ''));
                        if (!result.changes) throw new ChatStateError('Message not found.', 'MESSAGE_NOT_FOUND', 404);
                        const remaining = this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ? ORDER BY ordinal')
                            .all(id).map(item => item.message_id);
                        this.#reorder(id, remaining);
                        break;
                    }
                    case 'messages.reorder':
                        this.#reorder(id, Array.isArray(operation.messageIds) ? operation.messageIds.map(String) : []);
                        break;
                    case 'messages.clear':
                        if (operation.confirm !== 'CLEAR_CHAT') throw new ChatStateError('Explicit chat clear confirmation is required.', 'CLEAR_CONFIRMATION_REQUIRED', 400);
                        this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ?').run(id);
                        break;
                    case 'snapshot.replace':
                        this.#replaceSnapshot(id, operation.messages, operation.metadata, now, operation.allowClear === true);
                        break;
                    default:
                        throw new ChatStateError(`Unsupported chat operation: ${operation?.type}`, 'INVALID_OPERATION', 400);
                }
            }
            const nextRevision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            return { chatId: id, revision: nextRevision, createdMessageIds, projection: { pending: true } };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    #replaceSnapshot(chatId, messages, metadata, now, allowClear) {
        if (!Array.isArray(messages) || (!messages.length && !allowClear)) {
            throw new ChatStateError('An empty snapshot requires explicit clear authorization.', 'EMPTY_SNAPSHOT_REJECTED', 400);
        }
        const ids = messages.map(message => String(message?.message_id || ''));
        if (ids.some(id => !UUID_PATTERN.test(id)) || new Set(ids).size !== ids.length) {
            throw new ChatStateError('Every snapshot message requires a unique stable message_id.', 'MESSAGE_ID_REQUIRED', 428);
        }
        const existing = new Map(this.database.prepare(`SELECT message_id, payload_checksum FROM chat_messages WHERE chat_id = ?`)
            .all(chatId).map(row => [row.message_id, row.payload_checksum]));
        const keep = new Set(ids);
        for (const currentId of existing.keys()) {
            if (!keep.has(currentId)) this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND message_id = ?').run(chatId, currentId);
        }
        this.#parkMessageOrdinals(chatId, messages.length);
        const place = this.database.prepare('UPDATE chat_messages SET ordinal = ? WHERE chat_id = ? AND message_id = ?');
        for (const [ordinal, message] of messages.entries()) {
            const clean = { ...message };
            delete clean.message_id;
            const serialized = json(clean);
            if (!existing.has(ids[ordinal])) this.#insertMessage(chatId, ids[ordinal], ordinal, clean, now);
            else {
                place.run(ordinal, chatId, ids[ordinal]);
                if (existing.get(ids[ordinal]) !== checksum(serialized)) this.#replaceMessage(chatId, ids[ordinal], clean, now);
            }
        }
        if (metadata !== undefined) this.database.prepare('UPDATE chats SET metadata_json = ? WHERE id = ?').run(json(metadata), chatId);
    }

    renameChat({ chatId, name, expectedRevision, mutationId, loadToken }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const nextName = String(name || '').trim();
        if (!nextName) throw new ChatStateError('A chat name is required.', 'INVALID_CHAT_NAME', 400);
        const response = this.#mutation({ mutationId, chatId: id,
            payload: { action: 'chat.rename', chatId: id, name: nextName, expectedRevision }, apply: () => {
                const row = this.#chatRow(id);
                if (Number(row.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
                try {
                    this.database.prepare(`UPDATE chats SET display_name = ?, normalized_name = ?, revision = revision + 1,
                        projection_dirty = 1, updated_at = ? WHERE id = ?`)
                        .run(nextName, normalizeName(nextName), Date.now(), id);
                } catch (error) {
                    if (String(error.message).includes('UNIQUE')) throw new ChatStateError('A chat with this name already exists.', 'CHAT_NAME_CONFLICT', 409);
                    throw error;
                }
                return { chatId: id, name: nextName, revision: expectedRevision + 1 };
            } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    deleteChat({ chatId, expectedRevision, mutationId, loadToken }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const rowBefore = this.#chatRow(id);
        const projectionPath = this.#projectionPath(rowBefore);
        const response = this.#mutation({ mutationId, chatId: id,
            payload: { action: 'chat.delete', chatId: id, expectedRevision }, apply: () => {
                const row = this.#chatRow(id);
                if (Number(row.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
                const now = Date.now();
                this.database.prepare(`UPDATE chats SET deleted_at = ?, revision = revision + 1,
                    projection_dirty = 1, updated_at = ? WHERE id = ?`).run(now, now, id);
                this.database.prepare(`INSERT OR REPLACE INTO chat_projection_tombstones(projection_path, created_at)
                    VALUES (?, ?)`).run(projectionPath, now);
                return { chatId: id, revision: expectedRevision + 1, deleted: true };
            } });
        this.#processProjectionTombstones();
        return response;
    }

    restoreChat({ chatId, expectedRevision, mutationId }) {
        const id = String(chatId || '');
        const response = this.#mutation({ mutationId, chatId: id,
            payload: { action: 'chat.restore', chatId: id, expectedRevision }, apply: () => {
                const row = this.#chatRow(id, true);
                if (Number(row.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
                if (row.deleted_at === null) throw new ChatStateError('The chat is not deleted.', 'CHAT_NOT_DELETED', 409);
                const duplicate = this.database.prepare(`SELECT id FROM chats WHERE owner_id = ? AND normalized_name = ?
                    AND deleted_at IS NULL AND id <> ?`).get(row.owner_id, row.normalized_name, id);
                if (duplicate) throw new ChatStateError('Restore would conflict with an existing chat name.', 'CHAT_NAME_CONFLICT', 409);
                this.database.prepare(`UPDATE chats SET deleted_at = NULL, revision = revision + 1,
                    projection_dirty = 1, updated_at = ? WHERE id = ?`).run(Date.now(), id);
                return { chatId: id, revision: expectedRevision + 1, restored: true };
            } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision) };
    }

    purgeChat({ chatId, mutationId, confirm }) {
        const id = String(chatId || '');
        if (confirm !== `PURGE-${id}`) throw new ChatStateError('Exact purge confirmation is required.', 'PURGE_CONFIRMATION_REQUIRED', 400);
        return this.#mutation({ mutationId, chatId: id, payload: { action: 'chat.purge', chatId: id }, apply: () => {
            const row = this.#chatRow(id, true);
            if (row.deleted_at === null) throw new ChatStateError('Delete the chat before permanently purging it.', 'CHAT_NOT_DELETED', 409);
            const campaign = this.database.prepare(`SELECT payload FROM documents
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(id);
            const firstPartyCampaign = this.database.prepare(`SELECT payload FROM multihog_components
                WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(id);
            const scopeId = parse(firstPartyCampaign?.payload, {})?.lorebookScopeId
                || (campaign ? parse(campaign.payload, {})?.lorebookScopeId : null);
            this.database.prepare(`DELETE FROM multihog_mutation_receipts
                WHERE scope_type = 'campaign' AND scope_id = ?`).run(id);
            this.database.prepare(`DELETE FROM multihog_components
                WHERE scope_type = 'campaign' AND scope_id = ?`).run(id);
            this.database.prepare('DELETE FROM multihog_lifecycle_events WHERE chat_id = ?').run(id);
            this.database.prepare("DELETE FROM documents WHERE document_type = 'multihog-campaign' AND document_key = ?").run(id);
            this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(id);
            this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(id);
            this.database.prepare("DELETE FROM write_receipts WHERE document_type = 'multihog-campaign' AND document_key = ?").run(id);
            if (scopeId) {
                const books = this.database.prepare(`SELECT l.id, l.name FROM scope_books sb
                    JOIN lorebooks l ON l.id = sb.lorebook_id WHERE sb.scope_id = ?`).all(scopeId);
                this.database.prepare('DELETE FROM lore_change_sets WHERE scope_id = ?').run(scopeId);
                this.database.prepare('DELETE FROM mutation_receipts WHERE scope_id = ?').run(scopeId);
                this.database.prepare('DELETE FROM scope_books WHERE scope_id = ?').run(scopeId);
                this.database.prepare('DELETE FROM scope_state WHERE scope_id = ?').run(scopeId);
                for (const book of books) {
                    if (this.database.prepare('SELECT 1 FROM scope_books WHERE lorebook_id = ? LIMIT 1').get(book.id)) continue;
                    this.database.prepare(`INSERT OR REPLACE INTO projection_tombstones(filename, created_at)
                        VALUES (?, ?)`).run(sanitize(`${book.name}.json`), Date.now());
                    this.database.prepare('DELETE FROM lorebooks WHERE id = ?').run(book.id);
                }
            }
            this.database.prepare('UPDATE chat_owner_state SET current_chat_id = NULL, revision = revision + 1, updated_at = ? WHERE current_chat_id = ?')
                .run(Date.now(), id);
            this.database.prepare('DELETE FROM chats WHERE id = ?').run(id);
            return { chatId: id, purged: true };
        } });
    }

    branchChat({ sourceChatId, throughMessageId, name, mutationId, targetChatId, expectedRevision, loadToken,
        branchMessagePayload }) {
        const source = this.#chatRow(String(sourceChatId || ''));
        if (!Number.isInteger(expectedRevision)) {
            throw new ChatStateError('A source revision is required to create a branch.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        this.#verifyLoadToken(loadToken, source.id, expectedRevision);
        if (Number(source.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(source.revision));
        const targetId = UUID_PATTERN.test(targetChatId) ? targetChatId : crypto.randomUUID();
        const targetScopeId = targetId;
        const response = this.#mutation({ mutationId, chatId: targetId,
            payload: { action: 'chat.branch', sourceChatId, targetId, throughMessageId, name, targetScopeId,
                expectedRevision, branchMessagePayload }, apply: () => {
                const liveSource = this.#chatRow(source.id);
                if (Number(liveSource.revision) !== expectedRevision) {
                    throw new ChatRevisionConflictError(expectedRevision, Number(liveSource.revision));
                }
                const owner = this.database.prepare('SELECT * FROM chat_owners WHERE id = ?').get(source.owner_id);
                const sourceMessages = this.database.prepare(`SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY ordinal`).all(source.id);
                const boundary = throughMessageId ? sourceMessages.findIndex(row => row.message_id === throughMessageId) : sourceMessages.length - 1;
                if (boundary < 0) throw new ChatStateError('Branch message not found.', 'MESSAGE_NOT_FOUND', 404);
                const now = Date.now();
                const branchMetadata = { ...parse(source.metadata_json, {}),
                    main_chat_ref: { chatId: source.id, label: source.display_name } };
                this.database.prepare(`INSERT INTO chats(id, owner_id, kind, display_name, normalized_name, metadata_json,
                    revision, parent_chat_id, branch_message_id, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
                    .run(targetId, owner.id, source.kind, name, normalizeName(name), json(branchMetadata),
                        source.id, throughMessageId || null, now, now);
                for (const [ordinal, row] of sourceMessages.slice(0, boundary + 1).entries()) {
                    const messagePayload = ordinal === boundary && branchMessagePayload
                        ? branchMessagePayload : parse(row.payload_json, {});
                    this.#insertMessage(targetId, crypto.randomUUID(), ordinal, messagePayload, now);
                }
                const componentRows = this.database.prepare(`SELECT * FROM multihog_components
                    WHERE scope_type = 'campaign' AND scope_id = ? ORDER BY component_name`).all(source.id);
                const campaign = this.database.prepare(`SELECT * FROM documents
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(source.id);
                let clonedLore = { scopeId: null, bookMap: {}, entryMap: {} };
                if (componentRows.length) {
                    const combined = Object.assign({}, ...componentRows.map(row => parse(row.payload, {})));
                    const sourceScopeId = combined.lorebookScopeId;
                    clonedLore = this.#cloneLoreScopeAssociations(sourceScopeId, targetScopeId, now);
                    const insertComponent = this.database.prepare(`INSERT INTO multihog_components(
                        scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at
                    ) VALUES ('campaign', ?, ?, 1, ?, ?, ?, ?)`);
                    for (const row of componentRows) {
                        const value = parse(row.payload, {});
                        if (row.component_name === 'campaign-config') value.lorebookScopeId = targetScopeId;
                        const componentPayload = json(value);
                        insertComponent.run(targetId, row.component_name, componentPayload, checksum(componentPayload),
                            `${mutationId}:${row.component_name}`, now);
                    }
                } else if (campaign) {
                    const campaignValue = parse(campaign.payload, {});
                    const sourceScopeId = campaignValue.lorebookScopeId;
                    clonedLore = this.#cloneLoreScope(sourceScopeId, targetScopeId,
                        campaignValue.routerCampaignPrefix || campaignPrefix(source.id), campaignPrefix(targetId), now);
                    const remappedCampaign = remapLoreReferences(campaignValue, clonedLore.bookMap, clonedLore.entryMap);
                    remappedCampaign.lorebookScopeId = targetScopeId;
                    remappedCampaign.routerCampaignPrefix = campaignPrefix(targetId);
                    const campaignPayload = json(remappedCampaign);
                    this.database.prepare(`INSERT INTO documents(document_type, document_key, revision, payload, checksum,
                        mutation_id, updated_at) VALUES ('multihog-campaign', ?, 1, ?, ?, ?, ?)`)
                        .run(targetId, campaignPayload, checksum(campaignPayload), mutationId, now);
                }
                return { chatId: targetId, revision: 1, parentChatId: source.id,
                    lorebookScopeId: clonedLore.scopeId, bookIdMap: clonedLore.bookMap,
                    entryIdMap: clonedLore.entryMap, projection: { pending: true } };
            } });
        this.#projectSafely(targetId);
        return { ...response, ...this.#loadResponseIdentity(targetId, 1) };
    }

    #cloneLoreScope(sourceScopeId, targetScopeId, sourcePrefix, targetPrefix, now) {
        if (!sourceScopeId) return { scopeId: null, bookMap: {}, entryMap: {} };
        const sourceBooks = this.database.prepare(`SELECT l.* FROM scope_books sb
            JOIN lorebooks l ON l.id = sb.lorebook_id WHERE sb.scope_id = ? ORDER BY l.id`).all(sourceScopeId);
        const bookMap = {};
        const entryMap = {};
        const destinationNames = new Set();
        for (const book of sourceBooks) {
            let destination = book.name;
            if (sourcePrefix && book.name.toLocaleLowerCase() === sourcePrefix.toLocaleLowerCase()) destination = targetPrefix;
            else if (sourcePrefix && book.name.toLocaleLowerCase().startsWith(`${sourcePrefix.toLocaleLowerCase()}_`)) {
                destination = `${targetPrefix}${book.name.slice(sourcePrefix.length)}`;
            } else destination = `${targetPrefix}_${book.name}`;
            if (destinationNames.has(destination.toLocaleLowerCase())
                || this.database.prepare('SELECT 1 FROM lorebooks WHERE name = ? COLLATE NOCASE').get(destination)) {
                throw new ChatStateError(`Lorebook branch destination already exists: ${destination}`, 'LOREBOOK_NAME_CONFLICT', 409);
            }
            destinationNames.add(destination.toLocaleLowerCase());
            bookMap[book.name] = destination;
        }
        for (const sourceBook of sourceBooks) {
            const metadata = parse(sourceBook.metadata_json, {});
            if (metadata.name === sourceBook.name) metadata.name = bookMap[sourceBook.name];
            const insertedBook = this.database.prepare(`INSERT INTO lorebooks(name, metadata_json, revision,
                projection_dirty, projected_revision, created_at, updated_at) VALUES (?, ?, 1, 1, 0, ?, ?)`)
                .run(bookMap[sourceBook.name], json(metadata), now, now);
            const targetBookId = Number(insertedBook.lastInsertRowid);
            this.database.prepare('INSERT INTO scope_books(scope_id, lorebook_id, created_at) VALUES (?, ?, ?)')
                .run(targetScopeId, targetBookId, now);
            const sourceEntries = this.database.prepare('SELECT * FROM entries WHERE lorebook_id = ? ORDER BY uid').all(sourceBook.id);
            for (const sourceEntry of sourceEntries) {
                const placeholder = `PENDING:${crypto.randomUUID()}`;
                const sourceExtra = parse(sourceEntry.extra_json, {});
                const info = this.database.prepare(`INSERT INTO entries(public_id, id_prefix, lorebook_id, uid, category,
                    label, normalized_label, content, search_keywords, extra_json, revision, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
                    .run(placeholder, sourceEntry.id_prefix, targetBookId, sourceEntry.uid, sourceEntry.category,
                        sourceEntry.label, sourceEntry.normalized_label, sourceEntry.content, sourceEntry.search_keywords,
                        json(sourceExtra), now, now);
                const targetEntryId = Number(info.lastInsertRowid);
                const targetPublicId = `${sourceEntry.id_prefix}:${targetEntryId}`;
                const extensions = sourceExtra.extensions && typeof sourceExtra.extensions === 'object'
                    ? { ...sourceExtra.extensions } : {};
                extensions.multihogStableId = targetPublicId;
                this.database.prepare('UPDATE entries SET public_id = ?, extra_json = ? WHERE id = ?')
                    .run(targetPublicId, json({ ...sourceExtra, extensions }), targetEntryId);
                this.database.prepare(`INSERT INTO entry_keywords(entry_id, kind, ordinal, value, normalized_value)
                    SELECT ?, kind, ordinal, value, normalized_value FROM entry_keywords WHERE entry_id = ?`)
                    .run(targetEntryId, sourceEntry.id);
                entryMap[sourceEntry.public_id] = targetPublicId;
            }
        }
        const sourceState = this.database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(sourceScopeId);
        if (sourceState) {
            const state = remapLoreReferences(parse(sourceState.state_json, {}), bookMap, entryMap);
            this.database.prepare(`INSERT INTO scope_state(scope_id, state_json, revision, updated_at)
                VALUES (?, ?, 1, ?)`).run(targetScopeId, json(state), now);
        }
        return { scopeId: targetScopeId, bookMap, entryMap };
    }

    #cloneLoreScopeAssociations(sourceScopeId, targetScopeId, now) {
        if (!sourceScopeId) return { scopeId: null, bookMap: {}, entryMap: {} };
        this.database.prepare(`INSERT INTO scope_books(scope_id, lorebook_id, created_at)
            SELECT ?, lorebook_id, ? FROM scope_books WHERE scope_id = ?`).run(targetScopeId, now, sourceScopeId);
        const sourceState = this.database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(sourceScopeId);
        if (sourceState) {
            this.database.prepare(`INSERT INTO scope_state(scope_id, state_json, revision, updated_at)
                VALUES (?, ?, 1, ?)`).run(targetScopeId, sourceState.state_json, now);
        }
        return { scopeId: targetScopeId, bookMap: {}, entryMap: {} };
    }

    queueGeneration({ chatId, expectedRevision, mutationId, loadToken, userMessage,
        userMessageId: requestedUserMessageId, profileId = null, inputRevisions = {} }) {
        const id = String(chatId || '');
        if (!Number.isInteger(expectedRevision) || !userMessage || typeof userMessage !== 'object') {
            throw new ChatStateError('A chat revision and user message are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const failed = this.database.prepare(`SELECT j.id, j.kind, j.error_json FROM multihog_generation_jobs j
            WHERE j.chat_id = ? AND j.required = 1 AND j.status = 'failed' ORDER BY j.created_at`).all(id);
        if (failed.length) {
            throw new ChatStateError('Required post-turn work failed.', 'TURN_BARRIER_FAILED', 409, {
                jobs: failed.map(row => ({ id: row.id, kind: row.kind, error: parse(row.error_json, {}) })),
            });
        }
        const pending = this.database.prepare(`SELECT j.id, j.kind, j.status FROM multihog_generation_jobs j
            WHERE j.chat_id = ? AND j.required = 1
                AND j.status IN ('queued', 'running', 'waiting_retry', 'awaiting_client_tool')
            ORDER BY j.created_at`).all(id);
        if (pending.length) {
            throw new ChatStateError('Required post-turn work is still running.', 'TURN_BARRIER_PENDING', 409, { jobs: pending });
        }
        const runId = crypto.randomUUID();
        const prePromptJobId = crypto.randomUUID();
        const narratorJobId = crypto.randomUUID();
        const userMessageId = UUID_PATTERN.test(requestedUserMessageId) ? requestedUserMessageId : crypto.randomUUID();
        const assistantMessageId = crypto.randomUUID();
        const draftId = crypto.randomUUID();
        const profile = profileId ? this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(profileId) : null;
        if (profileId && !profile) throw new ChatStateError('Generation profile not found.', 'GENERATION_PROFILE_NOT_FOUND', 404);
        const profileSnapshot = profile ? {
            id: profile.id, name: profile.name, provider: profile.provider, revision: Number(profile.revision),
            config: parse(profile.config_json, {}), secretRefs: parse(profile.secret_refs_json, {}),
        } : { id: null, name: 'Unconfigured', provider: 'unconfigured', revision: 0, config: {}, secretRefs: {} };
        const payload = { action: 'generation.queue', chatId: id, expectedRevision, userMessage,
            userMessageId, profileId, inputRevisions };
        const response = this.#mutation({ mutationId, chatId: id, payload, apply: () => {
            const chat = this.#chatRow(id);
            if (Number(chat.revision) !== expectedRevision) {
                throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
            }
            const now = Date.now();
            const ordinal = Number(this.database.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS ordinal
                FROM chat_messages WHERE chat_id = ?`).get(id).ordinal);
            this.#insertMessage(id, userMessageId, ordinal, userMessage, now);
            const nextRevision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            this.database.prepare(`INSERT INTO chat_stream_drafts(
                draft_id, chat_id, message_id, mode, payload_json, draft_revision, base_chat_revision, updated_at
            ) VALUES (?, ?, ?, 'append', '{}', 1, ?, ?)`)
                .run(draftId, id, assistantMessageId, nextRevision, now);
            const promptSnapshot = { status: 'pending', chatId: id, chatRevision: nextRevision, inputRevisions };
            this.database.prepare(`INSERT INTO multihog_generation_runs(
                id, chat_id, user_message_id, assistant_message_id, status, profile_snapshot_json,
                prompt_snapshot_json, input_revisions_json, draft_id, mutation_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`)
                .run(runId, id, userMessageId, assistantMessageId, json(profileSnapshot), json(promptSnapshot),
                    json(inputRevisions), draftId, mutationId, now, now);
            this.database.prepare(`INSERT INTO multihog_generation_jobs(
                id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
                payload_json, attempt_count, created_at, updated_at
            ) VALUES (?, ?, ?, 'pre-prompt-context', 1, 'queued', '[]', ?, '{}', 0, ?, ?)`)
                .run(prePromptJobId, runId, id, json(inputRevisions), now, now);
            this.database.prepare(`INSERT INTO multihog_generation_jobs(
                id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
                payload_json, attempt_count, created_at, updated_at
            ) VALUES (?, ?, ?, 'narrator', 1, 'queued', ?, ?, '{}', 0, ?, ?)`)
                .run(narratorJobId, runId, id, json([prePromptJobId]), json(inputRevisions), now, now);
            this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, message_id, generation_id, chat_revision,
                component_revisions_json, mutation_id, payload_json, committed_at
            ) VALUES ('generation:queued', ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, userMessageId, runId, nextRevision, json(inputRevisions), mutationId,
                    json({ prePromptJobId, narratorJobId, draftId }), now);
            return { chatId: id, revision: nextRevision, runId, prePromptJobId, narratorJobId, draftId,
                userMessageId, assistantMessageId, status: 'queued' };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    selectMessageVariant({ chatId, messageId, variantId, expectedRevision, loadToken, mutationId }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const payload = { action: 'message.variant.select', chatId: id, messageId, variantId, expectedRevision };
        const response = this.#mutation({ mutationId, chatId: id, payload, apply: () => {
            const chat = this.#chatRow(id);
            if (Number(chat.revision) !== expectedRevision) {
                throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
            }
            const variant = this.database.prepare(`SELECT v.*, m.ordinal FROM multihog_message_variants v
                JOIN chat_messages m ON m.message_id = v.message_id
                WHERE v.id = ? AND v.message_id = ? AND v.chat_id = ?`).get(String(variantId || ''), String(messageId || ''), id);
            if (!variant) throw new ChatStateError('Message variant not found.', 'MESSAGE_VARIANT_NOT_FOUND', 404);
            const now = Date.now();
            const messagePayload = parse(variant.payload_json, {});
            this.database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?, search_text = ?,
                speaker = ?, revision = revision + 1, updated_at = ? WHERE message_id = ? AND chat_id = ?`)
                .run(variant.payload_json, variant.checksum, messageSearchText(messagePayload),
                    String(messagePayload.name || ''), now, messageId, id);
            this.database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
                VALUES (?, ?, 1, ?) ON CONFLICT(message_id) DO UPDATE SET variant_id = excluded.variant_id,
                    revision = multihog_variant_selection.revision + 1, selected_at = excluded.selected_at`)
                .run(messageId, variantId, now);
            this.database.prepare(`UPDATE multihog_variant_effect_sets SET selected = CASE WHEN variant_id = ? THEN 1 ELSE 0 END,
                updated_at = ? WHERE variant_id IN (SELECT id FROM multihog_message_variants WHERE message_id = ?)`)
                .run(variantId, now, messageId);
            const maxOrdinal = Number(this.database.prepare(`SELECT coalesce(max(ordinal), -1) AS ordinal
                FROM chat_messages WHERE chat_id = ?`).get(id).ordinal);
            let rebuildJobId = null;
            if (Number(variant.ordinal) < maxOrdinal) {
                this.database.prepare(`UPDATE multihog_variant_effect_sets SET invalidated_at = ?, updated_at = ?
                    WHERE variant_id IN (
                        SELECT v.id FROM multihog_message_variants v JOIN chat_messages m ON m.message_id = v.message_id
                        WHERE v.chat_id = ? AND m.ordinal > ?
                    )`).run(now, now, id, variant.ordinal);
                const runId = crypto.randomUUID();
                rebuildJobId = crypto.randomUUID();
                this.database.prepare(`INSERT INTO multihog_generation_runs(
                    id, chat_id, status, profile_snapshot_json, prompt_snapshot_json, input_revisions_json,
                    mutation_id, created_at, updated_at
                ) VALUES (?, ?, 'queued', '{}', '{}', ?, ?, ?, ?)`)
                    .run(runId, id, json({ chatRevision: expectedRevision + 1 }), `variant-rebuild:${mutationId}`, now, now);
                this.database.prepare(`INSERT INTO multihog_generation_jobs(
                    id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
                    payload_json, attempt_count, created_at, updated_at
                ) VALUES (?, ?, ?, 'derived-state-rebuild', 1, 'queued', '[]', ?, ?, 0, ?, ?)`)
                    .run(rebuildJobId, runId, id, json({ chatRevision: expectedRevision + 1 }),
                        json({ fromOrdinal: Number(variant.ordinal) }), now, now);
            }
            const nextRevision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, message_id, variant_id, chat_revision,
                component_revisions_json, mutation_id, payload_json, committed_at
            ) VALUES ('message:variant-selected', ?, ?, ?, ?, '{}', ?, ?, ?)`)
                .run(id, messageId, variantId, nextRevision, mutationId, json({ rebuildJobId }), now);
            return { chatId: id, messageId, variantId, revision: nextRevision,
                rebuildRequired: Boolean(rebuildJobId), rebuildJobId };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    finalizeGeneration({ runId, jobId, leaseToken, mutationId, payload: assistantPayload }) {
        if (!assistantPayload || typeof assistantPayload !== 'object') {
            throw new ChatStateError('A complete assistant payload is required.', 'INVALID_GENERATION_RESULT', 400);
        }
        const initialRun = this.database.prepare('SELECT chat_id FROM multihog_generation_runs WHERE id = ?').get(String(runId || ''));
        if (!initialRun) throw new ChatStateError('Generation run not found.', 'GENERATION_RUN_NOT_FOUND', 404);
        const response = this.#mutation({ mutationId, chatId: initialRun.chat_id,
            payload: { action: 'generation.finalize', runId, jobId, assistantPayload }, apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(runId);
                const job = this.database.prepare(`SELECT * FROM multihog_generation_jobs
                    WHERE id = ? AND run_id = ? AND kind = 'narrator'`).get(jobId, runId);
                if (!run || !job) throw new ChatStateError('Narrator job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (job.status !== 'running' || job.lease_token !== leaseToken) {
                    throw new ChatStateError('Narrator job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                const draft = this.database.prepare('SELECT * FROM chat_stream_drafts WHERE draft_id = ?').get(run.draft_id);
                if (!draft) throw new ChatStateError('Generation draft not found.', 'DRAFT_NOT_FOUND', 404);
                const chat = this.#chatRow(run.chat_id);
                if (Number(chat.revision) !== Number(draft.base_chat_revision)) {
                    throw new ChatRevisionConflictError(Number(draft.base_chat_revision), Number(chat.revision));
                }
                const now = Date.now();
                const ordinal = Number(this.database.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS ordinal
                    FROM chat_messages WHERE chat_id = ?`).get(chat.id).ordinal);
                this.#insertMessage(chat.id, run.assistant_message_id, ordinal, assistantPayload, now);
                const selected = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
                    .get(run.assistant_message_id);
                this.database.prepare('UPDATE multihog_message_variants SET source_run_id = ? WHERE id = ?')
                    .run(runId, selected.variant_id);
                this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(draft.draft_id);
                const nextRevision = Number(chat.revision) + 1;
                this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                    .run(nextRevision, now, chat.id);
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded', output_json = ?,
                    lease_token = NULL, lease_expires_at = NULL, error_json = NULL, updated_at = ?, completed_at = ?
                    WHERE id = ?`).run(json({ messageId: run.assistant_message_id, variantId: selected.variant_id }), now, now, job.id);
                const pipeline = [
                    ['map-and-relationships', [job.id]],
                    ['keyword-activation', []],
                    ['state-tracker', []],
                    ['combat-rng', []],
                    ['map-updater', []],
                    ['world-progression', []],
                    ['map-evolution', []],
                    ['lorebook-agent', []],
                    ['world-progression-recheck', []],
                ];
                const jobIds = {};
                for (const [kind] of pipeline) jobIds[kind] = crypto.randomUUID();
                const dependencies = {
                    'map-and-relationships': [job.id],
                    'keyword-activation': [jobIds['map-and-relationships']],
                    'state-tracker': [jobIds['keyword-activation']],
                    'combat-rng': [jobIds['state-tracker']],
                    'map-updater': [jobIds['combat-rng']],
                    'world-progression': [jobIds['combat-rng']],
                    'map-evolution': [jobIds['combat-rng']],
                    'lorebook-agent': [jobIds['map-updater'], jobIds['world-progression'], jobIds['map-evolution']],
                    'world-progression-recheck': [jobIds['lorebook-agent']],
                };
                const insertJob = this.database.prepare(`INSERT INTO multihog_generation_jobs(
                    id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
                    payload_json, attempt_count, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 1, 'queued', ?, ?, '{}', 0, ?, ?)`);
                for (const [kind] of pipeline) insertJob.run(jobIds[kind], runId, chat.id, kind,
                    json(dependencies[kind]), run.input_revisions_json, now, now);
                this.database.prepare(`UPDATE multihog_generation_runs SET status = 'streaming',
                    selected_variant_id = ?, draft_id = NULL, updated_at = ? WHERE id = ?`)
                    .run(selected.variant_id, now, runId);
                this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                    event_type, chat_id, message_id, variant_id, generation_id, chat_revision,
                    component_revisions_json, mutation_id, payload_json, committed_at
                ) VALUES ('generation:finalized', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                    .run(chat.id, run.assistant_message_id, selected.variant_id, runId, nextRevision,
                        run.input_revisions_json, mutationId, json({ jobs: jobIds }), now);
                return { chatId: chat.id, revision: nextRevision, runId, messageId: run.assistant_message_id,
                    variantId: selected.variant_id, status: 'streaming', jobs: jobIds };
            } });
        this.#projectSafely(response.chatId);
        return { ...response, ...this.#loadResponseIdentity(response.chatId, response.revision),
            projection: this.#projectionStatus(response.chatId) };
    }

    startStream({ chatId, expectedRevision, mutationId, loadToken, draftId: requestedDraftId,
        messageId, mode = 'append', payload = {} }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const draftId = UUID_PATTERN.test(requestedDraftId) ? requestedDraftId : crypto.randomUUID();
        const stableMessageId = UUID_PATTERN.test(messageId) ? messageId : crypto.randomUUID();
        return this.#mutation({ mutationId, chatId: id,
            payload: { action: 'stream.start', chatId: id, expectedRevision, draftId, messageId: stableMessageId, mode, payload }, apply: () => {
                const row = this.#chatRow(id);
                if (Number(row.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(row.revision));
                this.database.prepare(`INSERT INTO chat_stream_drafts(draft_id, chat_id, message_id, mode, payload_json,
                    draft_revision, base_chat_revision, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
                    .run(draftId, id, stableMessageId, mode, json(payload), expectedRevision, Date.now());
                return { chatId: id, draftId, messageId: stableMessageId, draftRevision: 1 };
            } });
    }

    checkpointStream({ draftId, expectedDraftRevision, mutationId, payload }) {
        return this.#mutation({ mutationId, payload: { action: 'stream.checkpoint', draftId, expectedDraftRevision, payload }, apply: () => {
            const row = this.database.prepare('SELECT * FROM chat_stream_drafts WHERE draft_id = ?').get(draftId);
            if (!row) throw new ChatStateError('Stream draft not found.', 'DRAFT_NOT_FOUND', 404);
            if (Number(row.draft_revision) !== expectedDraftRevision) {
                throw new ChatRevisionConflictError(expectedDraftRevision, Number(row.draft_revision));
            }
            const next = expectedDraftRevision + 1;
            this.database.prepare(`UPDATE chat_stream_drafts SET payload_json = ?, draft_revision = ?, updated_at = ?
                WHERE draft_id = ?`).run(json(payload), next, Date.now(), draftId);
            return { chatId: row.chat_id, draftId, draftRevision: next };
        } });
    }

    finishStream({ draftId, expectedDraftRevision, mutationId }) {
        const response = this.#mutation({ mutationId, payload: { action: 'stream.finish', draftId, expectedDraftRevision }, apply: () => {
            const draft = this.database.prepare('SELECT * FROM chat_stream_drafts WHERE draft_id = ?').get(draftId);
            if (!draft) throw new ChatStateError('Stream draft not found.', 'DRAFT_NOT_FOUND', 404);
            if (Number(draft.draft_revision) !== expectedDraftRevision) {
                throw new ChatRevisionConflictError(expectedDraftRevision, Number(draft.draft_revision));
            }
            const chat = this.#chatRow(draft.chat_id);
            if (Number(chat.revision) !== Number(draft.base_chat_revision)) {
                throw new ChatRevisionConflictError(Number(draft.base_chat_revision), Number(chat.revision));
            }
            const payload = parse(draft.payload_json, {});
            if (draft.mode === 'append') {
                const ordinal = Number(this.database.prepare('SELECT coalesce(max(ordinal), -1) + 1 AS ordinal FROM chat_messages WHERE chat_id = ?').get(chat.id).ordinal);
                this.#insertMessage(chat.id, draft.message_id, ordinal, payload);
            } else {
                this.#replaceMessage(chat.id, draft.message_id, payload, Date.now());
            }
            const nextRevision = Number(chat.revision) + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, Date.now(), chat.id);
            this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(draftId);
            return { chatId: chat.id, messageId: draft.message_id, revision: nextRevision };
        } });
        this.#projectSafely(response.chatId);
        return { ...response, ...this.#loadResponseIdentity(response.chatId, response.revision) };
    }

    abortStream({ draftId, mutationId }) {
        return this.#mutation({ mutationId, payload: { action: 'stream.abort', draftId }, apply: () => {
            const row = this.database.prepare('SELECT chat_id FROM chat_stream_drafts WHERE draft_id = ?').get(draftId);
            if (!row) return { draftId, aborted: false };
            this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(draftId);
            return { chatId: row.chat_id, draftId, aborted: true };
        } });
    }

    mutationStatus(mutationId) {
        const row = this.database.prepare(`SELECT response_json, committed_at FROM chat_mutation_receipts WHERE mutation_id = ?`)
            .get(String(mutationId || ''));
        return row ? { committed: true, committedAt: Number(row.committed_at), result: parse(row.response_json, {}) }
            : { committed: false };
    }

    search(query, { chatId, limit = 50 } = {}) {
        const tokens = String(query || '').normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) || [];
        if (!tokens.length) return [];
        const ftsQuery = tokens.map(token => `"${token.replaceAll('"', '""')}"*`).join(' AND ');
        return this.database.prepare(`SELECT m.chat_id AS chatId, m.message_id AS messageId, m.ordinal,
            m.payload_json AS payloadJson, bm25(chat_message_fts) AS score
            FROM chat_message_fts JOIN chat_messages m ON m.row_id = chat_message_fts.rowid
            JOIN chats c ON c.id = m.chat_id
            WHERE chat_message_fts MATCH ? AND c.deleted_at IS NULL ${chatId ? 'AND m.chat_id = ?' : ''}
            ORDER BY score LIMIT ?`).all(...(chatId ? [ftsQuery, chatId, Math.min(200, limit)] : [ftsQuery, Math.min(200, limit)]))
            .map(row => ({ ...row, payload: parse(row.payloadJson, {}), payloadJson: undefined }));
    }

    #projectionPath(row) {
        if (row.kind === 'group') return path.join(this.directories.groupChats, `${row.id}.jsonl`);
        return path.join(this.directories.chats, safeProjectionSegment(row.owner_key), `${row.id}.jsonl`);
    }

    #projectionStatus(chatId) {
        const row = this.database.prepare('SELECT projection_dirty, projected_revision, revision FROM chats WHERE id = ?').get(chatId);
        return row ? {
            pending: Boolean(row.projection_dirty),
            projectedRevision: Number(row.projected_revision),
            revision: Number(row.revision),
            error: this.projectionError?.message || null,
        } : { pending: false };
    }

    #renderProjection(row) {
        const metadata = parse(row.metadata_json, {});
        metadata.storage = { chatId: row.id, revision: Number(row.revision), name: row.display_name };
        const header = { chat_metadata: metadata, user_name: 'unused', character_name: 'unused' };
        const messages = this.database.prepare(`SELECT message_id, payload_json FROM chat_messages
            WHERE chat_id = ? ORDER BY ordinal`).all(row.id).map(publicMessage);
        return [header, ...messages].map(item => json(item)).join('\n');
    }

    #projectSafely(chatId) {
        try {
            const row = this.#chatRow(chatId, true);
            if (row.deleted_at !== null) return;
            const data = this.#renderProjection(row);
            const filePath = this.#projectionPath(row);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            this.testHooks.beforeProjection?.();
            writeFileAtomicSync(filePath, data, { encoding: 'utf8', fsync: true });
            const digest = checksum(data);
            this.database.exec('BEGIN IMMEDIATE');
            try {
                this.database.prepare(`UPDATE chats SET projection_dirty = 0, projected_revision = revision,
                    projection_checksum = ? WHERE id = ? AND revision = ?`).run(digest, chatId, row.revision);
                this.database.exec('COMMIT');
            } catch (error) {
                this.database.exec('ROLLBACK');
                throw error;
            }
            this.projectionError = null;
            this.#writeProjectionCatalog();
        } catch (error) {
            this.projectionError = error;
        }
    }

    #writeProjectionCatalog() {
        const catalog = this.listChats({ includeDeleted: false }).map(chat => ({
            chatId: chat.chatId,
            name: chat.name,
            kind: chat.kind,
            owner: chat.owner,
            revision: chat.revision,
        }));
        writeFileAtomicSync(path.join(this.userRoot, 'chat-projections.json'), json({ version: 1, chats: catalog }), {
            encoding: 'utf8', fsync: true,
        });
    }

    #processProjectionTombstones() {
        for (const row of this.database.prepare('SELECT projection_path FROM chat_projection_tombstones').all()) {
            try {
                fs.rmSync(row.projection_path, { force: true });
                this.database.prepare('DELETE FROM chat_projection_tombstones WHERE projection_path = ?').run(row.projection_path);
            } catch (error) {
                this.projectionError = error;
            }
        }
    }

    reconcileProjections() {
        this.#processProjectionTombstones();
        for (const row of this.database.prepare('SELECT id FROM chats WHERE projection_dirty = 1 AND deleted_at IS NULL').all()) {
            this.#projectSafely(row.id);
        }
    }

    #groupOwnersByLegacyName() {
        const result = new Map();
        if (!fs.existsSync(this.directories.groups)) return result;
        for (const entry of fs.readdirSync(this.directories.groups, { withFileTypes: true })) {
            if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.json') continue;
            const group = parse(fs.readFileSync(path.join(this.directories.groups, entry.name), 'utf8'), {});
            for (const name of Array.isArray(group.chats) ? group.chats : []) result.set(String(name), String(group.id || path.parse(entry.name).name));
            if (group.chat_id) result.set(String(group.chat_id), String(group.id || path.parse(entry.name).name));
        }
        return result;
    }

    #legacyFiles() {
        const files = [];
        if (fs.existsSync(this.directories.chats)) {
            for (const owner of fs.readdirSync(this.directories.chats, { withFileTypes: true })) {
                if (!owner.isDirectory() || owner.isSymbolicLink()) continue;
                const ownerPath = path.join(this.directories.chats, owner.name);
                for (const entry of fs.readdirSync(ownerPath, { withFileTypes: true })) {
                    if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.jsonl' && !UUID_PATTERN.test(path.parse(entry.name).name)) {
                        files.push({ path: path.join(ownerPath, entry.name), kind: 'character', ownerKey: owner.name });
                    }
                }
            }
        }
        const groupOwners = this.#groupOwnersByLegacyName();
        if (fs.existsSync(this.directories.groupChats)) {
            for (const entry of fs.readdirSync(this.directories.groupChats, { withFileTypes: true })) {
                const name = path.parse(entry.name).name;
                if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.jsonl' && !UUID_PATTERN.test(name)) {
                    files.push({ path: path.join(this.directories.groupChats, entry.name), kind: 'group', ownerKey: groupOwners.get(name) || 'orphan-group' });
                }
            }
        }
        return files;
    }

    #importLegacyChats() {
        if (this.database.prepare("SELECT value FROM app_metadata WHERE key = 'chat-jsonl-import-v1'").get()) return;
        const files = this.#legacyFiles();
        const imported = [];
        const legacyMap = new Map();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            for (const source of files) {
                const stat = fs.lstatSync(source.path);
                if (!stat.isFile() || stat.isSymbolicLink()) {
                    this.database.prepare(`INSERT INTO chat_migration_issues(source_path, issue, created_at)
                        VALUES (?, 'Unsupported link or non-file source', ?)`).run(source.path, Date.now());
                    continue;
                }
                const raw = fs.readFileSync(source.path, 'utf8');
                const lines = raw.split(/\r?\n/);
                let metadata = {};
                const messages = [];
                let issueCount = 0;
                for (const [index, line] of lines.entries()) {
                    if (!line.trim()) continue;
                    let value;
                    try {
                        value = JSON.parse(line);
                    } catch {
                        this.database.prepare(`INSERT INTO chat_migration_issues(source_path, line_number, raw_text, issue, created_at)
                            VALUES (?, ?, ?, 'Malformed JSONL line', ?)`).run(source.path, index + 1, line, Date.now());
                        issueCount++;
                        continue;
                    }
                    if (index === 0 && value?.chat_metadata) metadata = value.chat_metadata;
                    else messages.push(value);
                }
                const embeddedId = metadata?.storage?.chatId;
                const chatId = UUID_PATTERN.test(embeddedId) && !this.database.prepare('SELECT 1 FROM chats WHERE id = ?').get(embeddedId)
                    ? embeddedId : crypto.randomUUID();
                const owner = this.#getOrCreateOwner(source.kind, source.ownerKey);
                const name = path.parse(source.path).name;
                const now = Date.now();
                this.database.prepare(`INSERT INTO chats(id, owner_id, kind, display_name, normalized_name, metadata_json,
                    revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
                    .run(chatId, owner.id, source.kind, name, normalizeName(name), json(metadata), now, now);
                for (const [ordinal, payload] of messages.entries()) {
                    const embeddedMessageId = payload?.message_id;
                    const messageId = UUID_PATTERN.test(embeddedMessageId)
                        && !this.database.prepare('SELECT 1 FROM chat_messages WHERE message_id = ?').get(embeddedMessageId)
                        ? embeddedMessageId : crypto.randomUUID();
                    this.#insertMessage(chatId, messageId, ordinal, payload, now);
                }
                imported.push({ chatId, path: source.path });
                this.database.prepare(`INSERT INTO chat_migration_manifests(source_path, source_checksum, source_bytes,
                    line_count, message_count, issue_count, chat_id, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                    .run(source.path, checksum(raw), Buffer.byteLength(raw), lines.length, messages.length,
                        issueCount, chatId, Date.now());
                if (!legacyMap.has(name)) legacyMap.set(name, []);
                legacyMap.get(name).push(chatId);
            }

            for (const [legacyName, ids] of legacyMap.entries()) {
                if (ids.length !== 1) continue;
                const campaign = this.database.prepare(`SELECT 1 FROM documents
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(legacyName);
                if (!campaign || this.database.prepare(`SELECT 1 FROM documents
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(ids[0])) continue;
                this.database.prepare(`UPDATE documents SET document_key = ?
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(ids[0], legacyName);
                this.database.prepare('UPDATE campaign_history SET campaign_key = ? WHERE campaign_key = ?').run(ids[0], legacyName);
                this.database.prepare('UPDATE campaign_redo SET campaign_key = ? WHERE campaign_key = ?').run(ids[0], legacyName);
            }
            this.database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('chat-jsonl-import-v1', ?)`)
                .run(json({ importedAt: Date.now(), count: imported.length }));
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
        for (const item of imported) this.#projectSafely(item.chatId);
        this.assertHealthy();
        for (const item of imported) fs.rmSync(item.path, { force: true });
    }

    getStatus() {
        const database = fs.statSync(this.databasePath);
        const walPath = `${this.databasePath}-wal`;
        return {
            healthy: true,
            writable: !this.projectionError,
            databasePath: this.databasePath,
            databaseBytes: database.size,
            walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
            liveChats: Number(this.database.prepare('SELECT count(*) AS count FROM chats WHERE deleted_at IS NULL').get().count),
            deletedChats: Number(this.database.prepare('SELECT count(*) AS count FROM chats WHERE deleted_at IS NOT NULL').get().count),
            messageBytes: Number(this.database.prepare('SELECT coalesce(sum(length(payload_json)), 0) AS bytes FROM chat_messages').get().bytes),
            draftBytes: Number(this.database.prepare('SELECT coalesce(sum(length(payload_json)), 0) AS bytes FROM chat_stream_drafts').get().bytes),
            dirtyProjections: Number(this.database.prepare('SELECT count(*) AS count FROM chats WHERE projection_dirty = 1').get().count),
            projectionTombstones: Number(this.database.prepare('SELECT count(*) AS count FROM chat_projection_tombstones').get().count),
            migrationIssues: Number(this.database.prepare('SELECT count(*) AS count FROM chat_migration_issues').get().count),
            migrationManifests: Number(this.database.prepare('SELECT count(*) AS count FROM chat_migration_manifests').get().count),
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM chat_mutation_receipts').get().count),
            commitSequence: Number(this.database.prepare('SELECT coalesce(max(sequence), 0) AS sequence FROM user_commit_ledger').get().sequence),
            projectionBytes: directoryBytes(this.directories.chats) + directoryBytes(this.directories.groupChats),
            backupBytes: directoryBytes(path.join(this.userRoot, 'backups', 'user-state')),
            projectionError: this.projectionError?.message || null,
            recovery: this.redo.getStatus(),
        };
    }
}

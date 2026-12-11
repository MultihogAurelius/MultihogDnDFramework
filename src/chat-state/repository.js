import crypto from 'node:crypto';
import { captureGroupSpeaker, loadCharacter, resolveNarratorName } from '../multihog/prompt-sources.js';
import { validForegroundInstruction } from '../../public/scripts/multihog/foreground-instruction.js';
import { assertNoCompanionRun, finishCompanionRun, owningCompanionRun, saveCompanionProgress } from '../multihog/companion-run.js';
import { formatPlayerTurnCommentary } from '../../public/scripts/multihog/companion-contract.js';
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
import { userStateQuickCheckFailures } from '../user-state/quick-check.js';
import { MAP_TABLES } from '../lorebooks/map-store.js';
import { ENTITY_FIELDS_TABLES } from '../lorebooks/entity-fields.js';
import { registerRecoveryLog, unregisterRecoveryLog } from '../user-state/recovery-log-registry.js';
import { ensureMultihogSchema } from '../multihog/schema.js';
import { recordLifecycleEvent } from '../multihog/lifecycle-events.js';
import { applyVariantDerivedState, inheritVariantEffect, readVariantEffect, resetVariantEffectForRebuild, variantEffectNeedsRebuild } from '../multihog/variant-effects.js';
import { queueDerivedRebuild, rebuildProfile, rewindDerivedTimeline } from '../multihog/derived-rebuild.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { isGenerationAgentKind } from '../multihog/generation-profile-selection.js';
import { queuePostTurnPipeline } from '../multihog/post-turn-pipeline.js';
import { promoteNarratorToolEffects, releaseAbortedNarratorToolEffects } from '../multihog/narrator-tool-store.js';
import { composeManualTrackerPlan, validateManualTrackerOptions } from '../multihog/manual-tracker-plan.js';
import { captureBranchBaseline, cloneBranchState } from '../multihog/branch-state.js';
import { composeManualEvolutionPlan, validateManualEvolutionOptions } from '../multihog/manual-evolution-plan.js';
import { composeManualLorebookPlan, validateManualLorebookOptions } from '../multihog/manual-lorebook-plan.js';
import { composeManualUpdaterPlan, validateManualUpdaterOptions } from '../multihog/manual-updater-plan.js';
import { composeManualWorldPlan, validateManualWorldOptions } from '../multihog/manual-world-plan.js';
import { composeManualArchitectPlan, validateManualArchitectOptions } from '../multihog/manual-architect-plan.js';
import { listArchitectCharacterCards, inspectBiographyCharacter } from '../multihog/map-architect-character-references.js';
import { readScopedNpcEntry } from '../multihog/npc-edit-generation.js';
import { inspectNpcDestination, resolveCampaignNpcTarget } from '../multihog/npc-creation.js';
import { registerVisualSubject } from '../multihog/visual-subjects.js';
import { NPC_CARD_DEFAULTS, validNpcCardValue } from '../../public/scripts/multihog/npc-card-preferences.js';
import { narratorDefaultsForCampaign, validNarratorDefaults } from '../../public/scripts/multihog/narrator-defaults.js';

const RECEIPT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_LIMIT = 1000;
const CHAT_COMMIT_ACTIONS = new Set([
    'chat.create', 'chat.commit', 'chat.rename', 'chat.delete', 'chat.restore', 'chat.branch',
    'generation.queue', 'generation.finalize', 'message.variant.select', 'message.variant.delete',
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECOVERY_TABLES = Object.freeze([
    'lorebook_metadata',
    'entry_keywords', 'entries', 'scope_books', 'scope_state', 'lore_change_sets', 'mutation_receipts',
    'chat_messages', 'chat_stream_drafts', 'chat_owner_state', 'chats', 'chat_owners',
    'documents', 'campaign_history', 'campaign_redo', 'history_blobs', 'write_receipts',
    'lorebooks', 'projection_tombstones', ...MAP_TABLES, ...ENTITY_FIELDS_TABLES,
    'chat_projection_tombstones',
    'chat_mutation_receipts', 'user_commit_ledger',
    'multihog_generation_runs', 'multihog_generation_jobs', 'multihog_message_variants', 'multihog_rebuild_profiles',
    'multihog_narrator_tools', 'multihog_provider_accounting',
    'multihog_utility_runs', 'multihog_image_jobs',
    'multihog_visual_subjects',
    'multihog_variant_selection', 'multihog_variant_slots', 'multihog_variant_tombstones',
    'multihog_variant_effect_blobs', 'multihog_variant_effect_sets', 'multihog_stale_waivers', 'multihog_evolution_history',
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
            this.#backfillVariantSlots();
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

    #backfillVariantSlots() {
        if (this.database.prepare("SELECT 1 FROM app_metadata WHERE key = 'variant-slots-backfill-v1'").get()) return;
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const rows = this.database.prepare(`SELECT v.id, v.message_id, v.payload_json,
                CASE WHEN s.variant_id = v.id THEN 1 ELSE 0 END AS selected
                FROM multihog_message_variants v
                LEFT JOIN multihog_variant_selection s ON s.message_id = v.message_id
                ORDER BY v.created_at, v.rowid`).all();
            const slots = new Map();
            for (const row of rows) {
                const swipeId = Number(parse(row.payload_json, {})?.swipe_id ?? 0);
                if (!Number.isSafeInteger(swipeId) || swipeId < 0) continue;
                const key = `${row.message_id}:${swipeId}`;
                if (!slots.has(key) || row.selected || !slots.get(key).selected) slots.set(key, row);
            }
            const insert = this.database.prepare(`INSERT INTO multihog_variant_slots(message_id, swipe_id, variant_id)
                VALUES (?, ?, ?)`);
            for (const [key, row] of slots) insert.run(row.message_id, Number(key.slice(row.message_id.length + 1)), row.id);
            this.database.prepare("INSERT INTO app_metadata(key, value) VALUES ('variant-slots-backfill-v1', 'done')").run();
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    assertHealthy() {
        const failures = userStateQuickCheckFailures(this.database);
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
        // A token is scoped by the per-user secret, immutable chat ID, and exact
        // revision. Keeping it deterministic lets long-lived generation streams
        // publish the authoritative post-finalization identity without producing
        // a different snapshot on every poll.
        const payload = Buffer.from(json({ chatId, revision })).toString('base64url');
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

    #assertNoUnresolvedGeneration(chatId, companionOwnerId = null) {
        assertNoCompanionRun(this.database, chatId, companionOwnerId);
        const run = this.database.prepare(`SELECT id, status FROM multihog_generation_runs
            WHERE chat_id = ? AND status NOT IN ('finalized', 'failed', 'aborted')
            ORDER BY created_at DESC LIMIT 1`).get(chatId);
        if (run) {
            throw new ChatStateError(
                'The chat cannot be changed while its server-owned generation is unresolved.',
                'GENERATION_IN_PROGRESS',
                409,
                { runId: run.id, status: run.status },
            );
        }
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

    listMessageVariants({ chatId, messageId }) {
        const id = String(chatId || '');
        this.#chatRow(id);
        const message = this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ? AND message_id = ?')
            .get(id, String(messageId || ''));
        if (!message) throw new ChatStateError('Message not found.', 'MESSAGE_NOT_FOUND', 404);
        const selectedVariantId = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(message.message_id)?.variant_id || null;
        const slots = this.database.prepare(`SELECT s.variant_id AS variantId, s.swipe_id AS swipeId
            FROM multihog_variant_slots s JOIN multihog_message_variants v ON v.id = s.variant_id
            WHERE v.chat_id = ? AND s.message_id = ? ORDER BY s.swipe_id`).all(id, message.message_id);
        return { chatId: id, messageId: message.message_id, selectedVariantId,
            variants: slots.map(slot => ({ ...slot, selected: slot.variantId === selectedVariantId })) };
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
        this.redo.reconcileCommittedLedger(this.database);
        const requestChecksum = checksum(payload);
        const prior = this.#receipt(mutationId, requestChecksum);
        if (prior) return prior;
        const sequence = this.redo.reserveSequence();
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = RECOVERY_TABLES.map(table => ({ table, session: this.database.createSession({ table }) }));
        let response;
        let committed = false;
        try {
            response = apply(sequence);
            if (CHAT_COMMIT_ACTIONS.has(payload.action) && response?.chatId && Number.isInteger(response.revision)) {
                const operationTypes = Array.isArray(payload.operations)
                    ? [...new Set(payload.operations.map(operation => operation?.type).filter(Boolean))] : [];
                const affectedMessageIds = Array.isArray(response.affectedMessageIds)
                    ? response.affectedMessageIds : [];
                const messageId = response.messageId || response.userMessageId
                    || (affectedMessageIds.length === 1 ? affectedMessageIds[0] : null);
                recordLifecycleEvent(this.database, {
                    type: 'chat:committed', chatId: response.chatId, messageId,
                    variantId: response.variantId || null, generationId: response.runId || null,
                    chatRevision: response.revision, componentRevisions: response.componentRevisions || {},
                    mutationId, payload: {
                        action: payload.action, operationTypes,
                        affectedMessageIds: affectedMessageIds.slice(0, 32),
                        affectedMessageIdsTruncated: affectedMessageIds.length > 32,
                    },
                });
                if (response.loreChanged) recordLifecycleEvent(this.database, {
                    type: 'lore:changed', chatId: response.chatId, messageId,
                    variantId: response.variantId || null, chatRevision: response.revision,
                    mutationId, payload: { source: payload.action },
                });
            }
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
            committed = true;
            this.testHooks.afterCommit?.();
        } catch (error) {
            if (!committed) this.database.exec('ROLLBACK');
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
        this.redo.reconcileCommittedLedger(this.database);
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
        // Hash only client input. Server-allocated chat/message IDs must not cause a
        // byte-for-byte retry of the same create mutation to look different.
        const payload = { action: 'chat.create', chatId: UUID_PATTERN.test(requestedChatId) ? requestedChatId : null, kind, ownerKey, name, metadata,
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
            const componentRevisions = this.#initializeCampaignPreferences(chatId, mutationId, now);
            for (const item of prepared) this.#insertMessage(chatId, item.messageId, item.ordinal, item.payload, now);
            this.database.prepare(`INSERT INTO chat_owner_state(owner_id, current_chat_id, revision, updated_at)
                VALUES (?, ?, 1, ?) ON CONFLICT(owner_id) DO UPDATE SET current_chat_id = excluded.current_chat_id,
                revision = chat_owner_state.revision + 1, updated_at = excluded.updated_at`).run(owner.id, chatId, now);
            return { chatId, revision: 1, name: String(name || '').trim(), createdMessageIds: prepared.map(x => x.messageId),
                ...(Object.keys(componentRevisions).length ? { componentRevisions } : {}) };
        } });
        this.#projectSafely(response.chatId);
        return { ...response, ...this.#loadResponseIdentity(response.chatId, response.revision) };
    }

    /** Capture non-factory defaults once, inside chat.create's recovery transaction. Branches clone their source instead. */
    #initializeCampaignPreferences(chatId, mutationId, now) {
        const row = this.database.prepare(`SELECT payload, checksum FROM multihog_components
            WHERE scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config'`).get();
        if (!row) return {};
        const config = parse(row.payload);
        if (checksum(row.payload) !== row.checksum || !config || typeof config !== 'object' || Array.isArray(config)) {
            throw new ChatStateError('Global configuration failed its checksum. Chat creation was not committed.', 'STATE_CHECKSUM_MISMATCH', 503);
        }
        const scale = config.npcRelationshipMaxDefault ?? NPC_CARD_DEFAULTS.npcRelationshipMax;
        if (!validNpcCardValue('npcRelationshipMaxDefault', scale)) {
            throw new ChatStateError('The configured new-chat relationship scale is invalid.', 'INVALID_RELATIONSHIP_DEFAULT', 503);
        }
        const narrator = config.narratorDefaults === undefined ? {} : config.narratorDefaults;
        if (!validNarratorDefaults(narrator)) {
            throw new ChatStateError('The configured narrator defaults are invalid.', 'INVALID_NARRATOR_DEFAULTS', 503);
        }
        const components = {
            tracker: scale === NPC_CARD_DEFAULTS.npcRelationshipMax ? {} : { npcRelationshipMax: scale },
            'campaign-config': narratorDefaultsForCampaign(narrator),
        };
        const componentRevisions = {};
        const insert = this.database.prepare(`INSERT INTO multihog_components(scope_type, scope_id, component_name,
            revision, payload, checksum, mutation_id, updated_at) VALUES ('campaign', ?, ?, 1, ?, ?, ?, ?)`);
        for (const [component, value] of Object.entries(components)) {
            if (!Object.keys(value).length) continue;
            const payload = json(value);
            insert.run(chatId, component, payload, checksum(payload), mutationId, now);
            componentRevisions[component] = 1;
        }
        if (!Object.keys(componentRevisions).length) return componentRevisions;
        recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, chatRevision: 1,
            componentRevisions, mutationId, payload: { components: Object.keys(componentRevisions), reason: 'chat-created' }, now });
        return componentRevisions;
    }

    #loadResponseIdentity(chatId, revision) {
        return { loadToken: this.#loadToken(chatId, revision) };
    }

    getLoadIdentity(chatId) {
        const row = this.#chatRow(String(chatId || ''));
        const revision = Number(row.revision);
        return {
            chatId: row.id,
            name: row.display_name,
            revision,
            loadToken: this.#loadToken(row.id, revision),
        };
    }

    #activeGenerationDraftMessageIds(chatId) {
        return this.database.prepare(`SELECT d.message_id AS message_id FROM chat_stream_drafts d
            JOIN multihog_generation_runs r ON r.draft_id = d.draft_id
            WHERE r.chat_id = ? AND r.status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')`)
            .all(chatId).map(row => row.message_id);
    }

    /** Generation runs keep a FK to the user message; clear it before that row can be deleted. */
    #detachMessageReferences(chatId, messageIds) {
        const ids = [...new Set((messageIds || []).map(id => String(id || '')).filter(Boolean))];
        if (!ids.length) return;
        const placeholders = ids.map(() => '?').join(', ');
        this.database.prepare(`UPDATE multihog_generation_runs SET user_message_id = NULL, updated_at = ?
            WHERE chat_id = ? AND user_message_id IN (${placeholders})`).run(Date.now(), chatId, ...ids);
        // In-flight Narrator drafts are referenced with ON DELETE SET NULL. Deleting them
        // would strip draft_id and fail the job four times with DRAFT_NOT_FOUND.
        this.database.prepare(`DELETE FROM chat_stream_drafts WHERE chat_id = ? AND message_id IN (${placeholders})
            AND draft_id NOT IN (
                SELECT draft_id FROM multihog_generation_runs
                WHERE chat_id = ? AND draft_id IS NOT NULL
                  AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')
            )`).run(chatId, ...ids, chatId);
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

    #insertVariant(chatId, messageId, serializedPayload, now = Date.now(), { sourceRunId = null, inheritEffects = true } = {}) {
        const payloadChecksum = checksum(serializedPayload);
        const existing = this.database.prepare(`SELECT v.id FROM multihog_message_variants v
            LEFT JOIN multihog_variant_tombstones t ON t.variant_id = v.id
            WHERE v.message_id = ? AND v.checksum = ? AND t.variant_id IS NULL`).get(messageId, payloadChecksum);
        if (!existing && this.database.prepare(`SELECT 1 FROM multihog_message_variants
            WHERE message_id = ? AND checksum = ?`).get(messageId, payloadChecksum)) {
            throw new ChatStateError('An identical deleted swipe cannot be reused. Change the reply before saving it.',
                'VARIANT_PAYLOAD_REUSED', 409);
        }
        if (existing && this.database.prepare(`SELECT 1 FROM multihog_variant_slots
            WHERE variant_id = ? AND swipe_id <> ?`).get(existing.id, Number(parse(serializedPayload, {})?.swipe_id ?? 0))) {
            throw new ChatStateError('This reply belongs to a different swipe slot. Reload before saving.',
                'VARIANT_SLOT_CONFLICT', 409);
        }
        const variantId = existing?.id || crypto.randomUUID();
        const previousVariantId = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId)?.variant_id || null;
        if (!existing) {
            this.database.prepare(`INSERT INTO multihog_message_variants(
                id, chat_id, message_id, source_run_id, payload_json, checksum, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(variantId, chatId, messageId, sourceRunId,
                serializedPayload, payloadChecksum, now);
        }
        const swipeId = Number(parse(serializedPayload, {})?.swipe_id ?? 0);
        if (Number.isSafeInteger(swipeId) && swipeId >= 0) {
            this.database.prepare(`INSERT INTO multihog_variant_slots(message_id, swipe_id, variant_id)
                VALUES (?, ?, ?) ON CONFLICT(message_id, swipe_id) DO UPDATE SET variant_id = excluded.variant_id`)
                .run(messageId, swipeId, variantId);
        }
        this.database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
            VALUES (?, ?, 1, ?) ON CONFLICT(message_id) DO UPDATE SET variant_id = excluded.variant_id,
                revision = multihog_variant_selection.revision + 1, selected_at = excluded.selected_at`)
            .run(messageId, variantId, now);
        if (!inheritEffects) {
            this.database.prepare('UPDATE multihog_variant_effect_sets SET selected = 0, updated_at = ? WHERE variant_id = ?')
                .run(now, previousVariantId);
            resetVariantEffectForRebuild(this.database, { variantId, chatId, now });
        } else if (previousVariantId && previousVariantId !== variantId) {
            inheritVariantEffect(this.database, { fromVariantId: previousVariantId, toVariantId: variantId, chatId, now });
        }
        return variantId;
    }

    #replaceMessage(chatId, messageId, payload, now, options) {
        const clean = { ...payload };
        delete clean.message_id;
        const serialized = json(clean);
        const result = this.database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?,
            search_text = ?, speaker = ?, revision = revision + 1, updated_at = ?
            WHERE chat_id = ? AND message_id = ?`)
            .run(serialized, checksum(serialized), messageSearchText(clean), String(clean.name || ''), now, chatId, messageId);
        if (!result.changes) throw new ChatStateError(`Message not found: ${messageId}`, 'MESSAGE_NOT_FOUND', 404);
        this.#insertVariant(chatId, messageId, serialized, now, options);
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

    #hasVariantEffects(chatId) {
        return Boolean(this.database.prepare('SELECT 1 FROM multihog_variant_effect_sets WHERE chat_id = ? LIMIT 1')
            .get(chatId));
    }

    #tailRewindOrdinal(chatId, operations) {
        const rows = this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ? ORDER BY ordinal').all(chatId);
        if (!rows.length) return null;
        const remainingIds = rows.map(row => row.message_id);
        let rewindFrom = rows.length;
        for (const operation of operations) {
            if (operation?.type === 'messages.clear') {
                remainingIds.length = 0;
                rewindFrom = 0;
            } else if (operation?.type === 'message.delete') {
                const messageId = String(operation.messageId || '');
                if (remainingIds.length && remainingIds.at(-1) === messageId) {
                    remainingIds.pop();
                    rewindFrom = Math.min(rewindFrom, remainingIds.length);
                }
            } else if (operation?.type === 'snapshot.replace') {
                const incoming = Array.isArray(operation.messages) ? operation.messages : [];
                if (incoming.length < remainingIds.length
                    && incoming.every((message, index) => message?.message_id === remainingIds[index])) {
                    remainingIds.length = incoming.length;
                    rewindFrom = Math.min(rewindFrom, incoming.length);
                }
            }
        }
        return rewindFrom < rows.length ? rewindFrom : null;
    }

    #assertNoSnapshotSwipeSwitch(chatId, messageId, nextPayload) {
        const selected = this.database.prepare(`SELECT m.payload_json, s.variant_id, e.effect_json
            FROM chat_messages m JOIN multihog_variant_selection s ON s.message_id = m.message_id
            JOIN multihog_variant_effect_sets e ON e.variant_id = s.variant_id
            WHERE m.chat_id = ? AND m.message_id = ?`).get(chatId, messageId);
        if (!selected) return;
        const previousSwipe = Number(parse(selected.payload_json, {})?.swipe_id ?? 0);
        const nextSwipe = Number(nextPayload?.swipe_id ?? 0);
        if (previousSwipe !== nextSwipe) {
            const effects = readVariantEffect(this.database, selected.variant_id);
            const hasEffects = Object.values(effects.components || {})
                .some(component => Object.keys(component?.fields || {}).length > 0)
                || Object.keys(effects.lore?.scopeFields || {}).length > 0
                || Object.keys(effects.lore?.entries || {}).length > 0;
            if (!hasEffects) return;
            throw new ChatStateError('This swipe owns derived state. Select its immutable variant instead of replacing the chat snapshot.',
                'VARIANT_SELECTION_REQUIRED', 409, { messageId });
        }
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
            this.#assertNoUnresolvedGeneration(id);
            const now = Date.now();
            const createdMessageIds = {};
            const affectedMessageIds = new Set();
            const rememberMessage = messageId => {
                if (messageId && affectedMessageIds.size < 33) affectedMessageIds.add(messageId);
            };
            const hasEffects = this.#hasVariantEffects(id);
            const rewindOrdinal = hasEffects ? this.#tailRewindOrdinal(id, operations) : null;
            const derived = rewindOrdinal === null ? { componentRevisions: {}, loreChanged: false }
                : rewindDerivedTimeline(this.database, { chatId: id, ordinal: rewindOrdinal, now });
            for (const operation of operations) {
                switch (operation?.type) {
                    case 'metadata.replace': {
                        if (!operation.metadata || typeof operation.metadata !== 'object' || Array.isArray(operation.metadata)) {
                            throw new ChatStateError('Chat metadata must be an object.', 'INVALID_METADATA', 400);
                        }
                        this.#replaceChatMetadata(id, operation.metadata);
                        break;
                    }
                    case 'metadata.patch': {
                        if (!operation.patch || typeof operation.patch !== 'object' || Array.isArray(operation.patch)
                            || Object.keys(operation.patch).some(key => ['__proto__', 'constructor', 'prototype', 'storage'].includes(key))) {
                            throw new ChatStateError('Chat metadata patch must contain valid fields.', 'INVALID_METADATA', 400);
                        }
                        const current = parse(this.database.prepare('SELECT metadata_json FROM chats WHERE id = ?').get(id).metadata_json, {});
                        const next = { ...current, ...(operation.patch || {}) };
                        this.database.prepare('UPDATE chats SET metadata_json = ? WHERE id = ?').run(json(next), id);
                        break;
                    }
                    case 'message.append': {
                        const messageId = UUID_PATTERN.test(operation.messageId) ? operation.messageId : crypto.randomUUID();
                        const ordinal = Number(this.database.prepare('SELECT coalesce(max(ordinal), -1) + 1 AS ordinal FROM chat_messages WHERE chat_id = ?').get(id).ordinal);
                        this.#insertMessage(id, messageId, ordinal, operation.payload || {}, now);
                        rememberMessage(messageId);
                        if (operation.clientId) createdMessageIds[operation.clientId] = messageId;
                        break;
                    }
                    case 'message.replace':
                        this.#assertNoSnapshotSwipeSwitch(id, String(operation.messageId || ''), operation.payload);
                        this.#replaceMessage(id, String(operation.messageId || ''), operation.payload || {}, now);
                        rememberMessage(String(operation.messageId || ''));
                        break;
                    case 'message.delete': {
                        const messageId = String(operation.messageId || '');
                        this.#detachMessageReferences(id, [messageId]);
                        const result = this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND message_id = ?')
                            .run(id, messageId);
                        if (!result.changes) throw new ChatStateError('Message not found.', 'MESSAGE_NOT_FOUND', 404);
                        rememberMessage(messageId);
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
                        this.#detachMessageReferences(id, this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ?')
                            .all(id).map(row => row.message_id));
                        this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ?').run(id);
                        break;
                    case 'snapshot.replace':
                        if (Array.isArray(operation.messages)) {
                            const existingIds = new Set(this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ?')
                                .all(id).map(row => row.message_id));
                            for (const message of operation.messages) {
                                if (existingIds.has(message?.message_id)) {
                                    this.#assertNoSnapshotSwipeSwitch(id, message.message_id, message);
                                }
                            }
                        }
                        for (const messageId of this.#replaceSnapshot(id, operation.messages, operation.metadata,
                            now, operation.allowClear === true)) rememberMessage(messageId);
                        break;
                    default:
                        throw new ChatStateError(`Unsupported chat operation: ${operation?.type}`, 'INVALID_OPERATION', 400);
                }
            }
            const nextRevision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            const rebuild = null;
            return { chatId: id, revision: nextRevision, createdMessageIds,
                affectedMessageIds: [...affectedMessageIds],
                componentRevisions: derived.componentRevisions, loreChanged: derived.loreChanged,
                projection: { pending: true }, rebuild };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    #replaceChatMetadata(chatId, metadata) {
        // Native snapshot saves can carry metadata captured before the scenario was applied.
        const current = parse(this.database.prepare('SELECT metadata_json FROM chats WHERE id = ?').get(chatId).metadata_json, {});
        const next = Object.hasOwn(current, 'multihogScenario') ? { ...metadata, multihogScenario: current.multihogScenario } : metadata;
        this.database.prepare('UPDATE chats SET metadata_json = ? WHERE id = ?').run(json(next), chatId);
    }

    #replaceSnapshot(chatId, messages, metadata, now, allowClear) {
        if (!Array.isArray(messages)) {
            throw new ChatStateError('An empty snapshot requires explicit clear authorization.', 'EMPTY_SNAPSHOT_REJECTED', 400);
        }
        const ids = messages.map(message => String(message?.message_id || ''));
        if (ids.some(id => !UUID_PATTERN.test(id)) || new Set(ids).size !== ids.length) {
            throw new ChatStateError('Every snapshot message requires a unique stable message_id.', 'MESSAGE_ID_REQUIRED', 428);
        }
        const existing = new Map(this.database.prepare(`SELECT message_id, payload_checksum FROM chat_messages WHERE chat_id = ?`)
            .all(chatId).map(row => [row.message_id, row.payload_checksum]));
        if (!messages.length && existing.size && !allowClear) {
            throw new ChatStateError('An empty snapshot requires explicit clear authorization.', 'EMPTY_SNAPSHOT_REJECTED', 400);
        }
        const draftMessageIds = new Set(this.#activeGenerationDraftMessageIds(chatId));
        const committed = messages.filter(message => !draftMessageIds.has(String(message?.message_id || '')));
        const committedIds = committed.map(message => String(message.message_id));
        const keep = new Set(committedIds);
        const removed = [...existing.keys()].filter(currentId => !keep.has(currentId));
        const affected = removed.slice(0, 33);
        this.#detachMessageReferences(chatId, removed);
        for (const currentId of removed) {
            this.database.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND message_id = ?').run(chatId, currentId);
        }
        this.#parkMessageOrdinals(chatId, committed.length);
        const place = this.database.prepare('UPDATE chat_messages SET ordinal = ? WHERE chat_id = ? AND message_id = ?');
        for (const [ordinal, message] of committed.entries()) {
            const clean = { ...message };
            delete clean.message_id;
            const serialized = json(clean);
            const messageId = committedIds[ordinal];
            if (!existing.has(messageId)) {
                this.#insertMessage(chatId, messageId, ordinal, clean, now);
                if (affected.length < 33) affected.push(messageId);
            }
            else {
                place.run(ordinal, chatId, messageId);
                if (existing.get(messageId) !== checksum(serialized)) {
                    this.#replaceMessage(chatId, messageId, clean, now);
                    if (affected.length < 33) affected.push(messageId);
                }
            }
        }
        if (metadata !== undefined) this.#replaceChatMetadata(chatId, metadata);
        return affected;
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
                this.#assertNoUnresolvedGeneration(id);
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
                this.#assertNoUnresolvedGeneration(id);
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
            const firstPartyCampaign = this.database.prepare(`SELECT payload FROM multihog_components
                WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(id);
            const scopeId = parse(firstPartyCampaign?.payload, {})?.lorebookScopeId || null;
            this.database.prepare(`DELETE FROM multihog_mutation_receipts
                WHERE scope_type = 'campaign' AND scope_id = ?`).run(id);
            this.database.prepare(`DELETE FROM multihog_components
                WHERE scope_type = 'campaign' AND scope_id = ?`).run(id);
            this.database.prepare('DELETE FROM multihog_lifecycle_events WHERE chat_id = ?').run(id);
            this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(id);
            this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(id);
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

    branchChat({ sourceChatId, throughMessageId, throughVariantId, name, mutationId, targetChatId, expectedRevision, loadToken,
        branchMessagePayload }) {
        const source = this.#chatRow(String(sourceChatId || ''));
        if (!Number.isInteger(expectedRevision)) {
            throw new ChatStateError('A source revision is required to create a branch.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        this.#verifyLoadToken(loadToken, source.id, expectedRevision);
        if (!UUID_PATTERN.test(targetChatId)) throw new ChatStateError('An immutable target chat UUID is required.', 'TARGET_CHAT_ID_REQUIRED', 428);
        const targetId = targetChatId;
        const targetScopeId = targetId;
        const response = this.#mutation({ mutationId, chatId: targetId,
            payload: { action: 'chat.branch', sourceChatId, targetId, throughMessageId, throughVariantId, name, targetScopeId,
                expectedRevision, branchMessagePayload }, apply: () => {
                const liveSource = this.#chatRow(source.id);
                if (Number(liveSource.revision) !== expectedRevision) {
                    throw new ChatRevisionConflictError(expectedRevision, Number(liveSource.revision));
                }
                this.#assertNoUnresolvedGeneration(source.id);
                const owner = this.database.prepare('SELECT * FROM chat_owners WHERE id = ?').get(source.owner_id);
                const sourceMessages = this.database.prepare(`SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY ordinal`).all(source.id);
                const boundary = throughMessageId ? sourceMessages.findIndex(row => row.message_id === throughMessageId) : sourceMessages.length - 1;
                if (boundary < 0) throw new ChatStateError('Branch message not found.', 'MESSAGE_NOT_FOUND', 404);
                const boundaryMessage = sourceMessages[boundary];
                const selectedBoundary = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(boundaryMessage.message_id);
                const boundaryVariantId = throughVariantId || selectedBoundary?.variant_id;
                const boundaryVariant = this.database.prepare(`SELECT v.payload_json, slot.swipe_id FROM multihog_message_variants v
                    JOIN multihog_variant_slots slot ON slot.variant_id = v.id WHERE v.id = ? AND v.chat_id = ? AND v.message_id = ?`)
                    .get(boundaryVariantId, source.id, boundaryMessage.message_id);
                if (!boundaryVariant) throw new ChatStateError('Branch variant not found.', 'MESSAGE_VARIANT_NOT_FOUND', 404);
                const boundaryPayload = boundaryVariantId === selectedBoundary?.variant_id
                    ? parse(boundaryMessage.payload_json, {}) : { ...parse(boundaryVariant.payload_json, {}),
                        swipes: parse(boundaryMessage.payload_json, {}).swipes,
                        swipe_info: parse(boundaryMessage.payload_json, {}).swipe_info, swipe_id: Number(boundaryVariant.swipe_id) };
                if (branchMessagePayload) for (const key of ['mes', 'is_user', 'is_system', 'swipe_id', 'swipes']) {
                    if (Object.hasOwn(branchMessagePayload, key) && json(branchMessagePayload[key]) !== json(boundaryPayload[key])) {
                        throw new ChatStateError('The branch boundary no longer matches its selected variant.', 'BRANCH_VARIANT_CONFLICT', 409);
                    }
                }
                const now = Date.now();
                const baseline = captureBranchBaseline(this.database, { chatId: source.id, boundary, boundaryVariantId, now });
                const branchMetadata = { ...parse(source.metadata_json, {}),
                    main_chat_ref: { chatId: source.id, label: source.display_name } };
                this.database.prepare(`INSERT INTO chats(id, owner_id, kind, display_name, normalized_name, metadata_json,
                    revision, parent_chat_id, branch_message_id, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
                    .run(targetId, owner.id, source.kind, name, normalizeName(name), json(branchMetadata),
                        source.id, throughMessageId || null, now, now);
                const copiedMessages = sourceMessages.slice(0, boundary + 1);
                const messageMap = Object.fromEntries(copiedMessages.map(row => [row.message_id, crypto.randomUUID()]));
                const clonedLore = cloneBranchState(this.database, { baseline, targetChatId: targetId,
                    name, mutationId, messageMap, now, createMessages: remap => {
                        for (const [ordinal, row] of copiedMessages.entries()) {
                            const original = ordinal === boundary ? boundaryPayload : parse(row.payload_json, {});
                            const messagePayload = ordinal === boundary && branchMessagePayload
                                ? { ...original, ...branchMessagePayload,
                                    extra: { ...(original.extra || {}), ...(branchMessagePayload.extra || {}) } } : original;
                            this.#insertMessage(targetId, messageMap[row.message_id], ordinal, remap(messagePayload), now);
                        }
                    } });
                const rebuild = null;
                const componentRevisions = Object.fromEntries(this.database.prepare(`SELECT component_name FROM multihog_components
                    WHERE scope_type = 'campaign' AND scope_id = ?`).all(targetId).map(row => [row.component_name, 1]));
                recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId: targetId, chatRevision: 1,
                    componentRevisions, mutationId, payload: { parentChatId: source.id, branchMessageId: boundaryMessage.message_id }, now });
                recordLifecycleEvent(this.database, { type: 'lore:changed', chatId: targetId, chatRevision: 1,
                    mutationId, payload: { scopeId: targetScopeId, affectedIds: Object.values(clonedLore.entryMap).slice(0, 100),
                        affectedCount: Object.keys(clonedLore.entryMap).length, reason: 'branch' }, now });
                return { chatId: targetId, revision: 1, parentChatId: source.id,
                    lorebookScopeId: clonedLore.scopeId, bookIdMap: clonedLore.bookMap,
                    entryIdMap: clonedLore.entryMap, visualSubjectIdMap: clonedLore.subjectMap, rebuild, projection: { pending: true } };
            } });
        this.#projectSafely(targetId);
        return { ...response, ...this.#loadResponseIdentity(targetId, 1) };
    }

    #captureGenerationInputRevisions(chatId, chatRevision, profileRevision) {
        const revisions = { chat: Number(chatRevision), profile: Number(profileRevision || 0) };
        for (const component of Object.values(MULTIHOG_COMPONENTS)) revisions[component] = 0;
        const rows = this.database.prepare(`SELECT component_name, revision FROM multihog_components
            WHERE (scope_type = 'global' AND scope_id = 'current')
               OR (scope_type = 'campaign' AND scope_id = ?)`).all(chatId);
        for (const row of rows) revisions[row.component_name] = Number(row.revision);
        const campaignConfig = this.database.prepare(`SELECT payload FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
        const scopeId = String(parse(campaignConfig?.payload, {})?.lorebookScopeId || chatId);
        const scope = this.database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId);
        revisions.loreScope = Number(scope?.revision || 0);
        return revisions;
    }

    /**
     * A failed Narrator with no committed reply must not brick the next send.
     * Required jobs after a selected variant still close the turn barrier.
     */
    #abortUncommittedFailedRuns(chatId, now) {
        const failed = this.database.prepare(`SELECT j.id, j.kind, j.run_id, j.error_json, r.selected_variant_id,
            json_extract(r.prompt_snapshot_json, '$.mode') AS run_mode
            FROM multihog_generation_jobs j
            JOIN multihog_generation_runs r ON r.id = j.run_id
            WHERE j.chat_id = ? AND j.required = 1 AND j.status = 'failed' ORDER BY j.created_at`).all(chatId);
        const uncommittedRunIds = [...new Set(failed
            .filter(row => !row.selected_variant_id && row.run_mode !== 'manual')
            .map(row => row.run_id))];
        for (const runId of uncommittedRunIds) {
            this.database.prepare(`UPDATE multihog_generation_runs SET status = 'aborted', updated_at = ?
                WHERE id = ? AND selected_variant_id IS NULL
                AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')`).run(now, runId);
            releaseAbortedNarratorToolEffects(this.database, runId);
            this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'cancelled', lease_token = NULL,
                lease_expires_at = NULL, updated_at = ?, completed_at = ? WHERE run_id = ?
                AND status IN ('queued', 'running', 'waiting_retry', 'awaiting_client_tool', 'failed')`).run(now, now, runId);
            const draft = this.database.prepare('SELECT draft_id FROM multihog_generation_runs WHERE id = ?').get(runId);
            if (draft?.draft_id) {
                this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(draft.draft_id);
            }
        }
        return failed
            .filter(row => row.selected_variant_id || !uncommittedRunIds.includes(row.run_id))
            .map(row => ({
                id: row.id, runId: row.run_id, kind: row.kind, error: parse(row.error_json, {}),
            }));
    }

    /** Queue a durable manual Tracker task without appending or regenerating any chat message. */
    queueTrackerTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'state-tracker', intent: validateManualTrackerOptions(options) });
    }

    queueEvolutionTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'map-evolution', intent: validateManualEvolutionOptions(options) });
    }

    queueLorebookTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'lorebook-agent', intent: validateManualLorebookOptions(options) });
    }

    queueUpdaterTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'map-updater', intent: validateManualUpdaterOptions(options) });
    }

    queueWorldTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'world-progression', intent: validateManualWorldOptions(options) });
    }

    queueArchitectTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, options = {} }) {
        return this.#queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision,
            kind: 'map-architect', intent: validateManualArchitectOptions(options) });
    }

    resolveBiographyCharacter({ chatId, expectedRevision, mutationId, loadToken, externalKey }) {
        if (typeof externalKey !== 'string' || !externalKey.trim() || externalKey.length > 512
            || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
            throw new ChatStateError('A native card alias and loaded revision are required.', 'CHARACTER_REFERENCE_REQUIRED', 428);
        }
        const id = String(chatId || '');
        return this.#mutation({ mutationId, chatId: id, payload: { action: 'character.reference', chatId: id, expectedRevision, externalKey },
            apply: () => {
                this.#verifyLoadToken(loadToken, id, expectedRevision);
                const chat = this.#chatRow(id);
                if (Number(chat.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
                const card = inspectBiographyCharacter(this.directories, externalKey);
                const key = externalKey.replace(/\.png$/i, '');
                const owners = this.database.prepare("SELECT id FROM chat_owners WHERE kind = 'character' AND external_key IN (?, ?)").all(key, `${key}.png`);
                if (owners.length > 1) throw new ChatStateError('Character owner aliases are ambiguous.', 'CHARACTER_CARD_OWNER_AMBIGUOUS', 409);
                const owner = owners[0] || this.#getOrCreateOwner('character', key);
                return { id: owner.id, name: card.name, checksum: card.checksum };
            } });
    }

    resolveVisualSubject({ chatId, expectedRevision, loadToken, selector, mutationId }) {
        return this.#mutation({ mutationId, chatId, payload: { action: 'visual.subject.resolve', chatId, expectedRevision, selector }, apply: () => {
            this.#verifyLoadToken(loadToken, chatId, expectedRevision);
            const chat = this.#chatRow(chatId);
            if (chat.revision !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, chat.revision);
            const subject = registerVisualSubject(this.database, chatId, selector);
            const visual = this.database.prepare(`SELECT revision FROM multihog_components WHERE scope_type = 'campaign'
                AND scope_id = ? AND component_name = 'visual'`).get(chatId);
            return { chatId, chatRevision: chat.revision, subject, visualRevision: Number(visual?.revision || 0) };
        } });
    }

    readNpcCreationTarget({ chatId, expectedRevision, loadToken, bookName }) {
        this.#verifyLoadToken(loadToken, chatId, expectedRevision);
        const chat = this.#chatRow(chatId);
        if (chat.revision !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, chat.revision);
        let target;
        if (bookName === null || bookName === undefined) {
            target = resolveCampaignNpcTarget(this.database, chatId);
        } else {
            const book = this.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(String(bookName));
            target = book ? { bookId: Number(book.id) } : { newBookName: bookName };
        }
        return { chatId, chatRevision: chat.revision, ...inspectNpcDestination(this.database, chatId, target) };
    }

    validateLoadedChat({ chatId, expectedRevision, loadToken }) {
        this.#verifyLoadToken(loadToken, chatId, expectedRevision);
        const chat = this.#chatRow(chatId);
        if (chat.revision !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, chat.revision);
        return { chatId, revision: chat.revision };
    }

    readNpcEditorEntry({ chatId, expectedRevision, loadToken, entryId }) {
        const chat = this.validateLoadedChat({ chatId, expectedRevision, loadToken });
        return { chatId, chatRevision: chat.revision, ...readScopedNpcEntry(this.database, chatId, entryId) };
    }

    commitNpcEditorEntry({ chatId, expectedRevision, loadToken, entryId, expectedEntryRevision,
        expectedBookRevision, expectedScopeRevision, content = '', fields, mutationId }, lore) {
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1
            || ![expectedEntryRevision, expectedBookRevision].every(value => Number.isSafeInteger(value) && value > 0)
            || !Number.isSafeInteger(expectedScopeRevision) || expectedScopeRevision < 0
            || typeof content !== 'string' || content.length > 64_000) throw new ChatStateError('A loaded revisioned NPC edit is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const payload = { action: 'npc.entry.edit', chatId, expectedRevision, entryId, expectedEntryRevision, expectedBookRevision, expectedScopeRevision, content, ...(fields === undefined ? {} : { fields }) };
        return this.#mutation({ mutationId, chatId, payload, apply: () => {
            const current = this.readNpcEditorEntry({ chatId, expectedRevision, loadToken, entryId });
            const entry = current.entry;
            if (entry.revision !== expectedEntryRevision || entry.bookRevision !== expectedBookRevision
                || current.scopeRevision !== expectedScopeRevision) throw new ChatStateError('NPC lore changed. Reopen the editor.', 'REVISION_CONFLICT', 409);
            if (this.database.prepare('SELECT count(*) AS n FROM scope_books WHERE lorebook_id = ?').get(entry.bookId).n !== 1) {
                throw new ChatStateError('Shared books cannot be edited as private campaign NPCs.', 'NPC_BOOK_SHARED', 409);
            }
            const operations = [{ op: 'replace', id: entry.id, content, ...(fields === undefined ? {} : { fields }) }];
            const result = lore.withTransaction(this.database, view => view.commitEntries({ scopeId: current.scopeId, chatId,
                mutationId: `npc-editor:${mutationId}`, expectedScopeRevision, expectedBookRevisions: { [entry.book]: expectedBookRevision },
                operations }));
            return { ...this.readNpcEditorEntry({ chatId, expectedRevision, loadToken, entryId }), affectedIds: result.affectedIds, projection: 'dirty' };
        } });
    }

    architectReferenceCatalog({ chatId, expectedRevision, mutationId, loadToken }) {
        const id = String(chatId || '');
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ChatStateError(
            'A loaded chat revision is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        // Catalog bodies are reads, not retry snapshots. Receipts retain only registration acknowledgement.
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const current = this.#chatRow(id);
        if (Number(current.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(current.revision));
        let native;
        this.#mutation({ mutationId, chatId: id, payload: { action: 'architect.references', chatId: id, expectedRevision },
            apply: () => {
                this.#verifyLoadToken(loadToken, id, expectedRevision);
                const chat = this.#chatRow(id);
                if (Number(chat.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
                native = listArchitectCharacterCards(this.directories);
                for (const card of native.cards) {
                    const owners = this.database.prepare("SELECT * FROM chat_owners WHERE kind = 'character' AND external_key IN (?, ?)")
                        .all(card.externalKey, `${card.externalKey}.png`);
                    if (owners.length > 1) throw new ChatStateError('Character owner aliases are ambiguous.', 'MAP_ARCHITECT_CHARACTER_OWNER_AMBIGUOUS', 409);
                    if (!owners[0]) this.#getOrCreateOwner('character', card.externalKey);
                }
                return { registered: true };
            } });
        const config = this.database.prepare(`SELECT payload FROM multihog_components WHERE scope_type = 'campaign'
            AND scope_id = ? AND component_name = 'campaign-config'`).get(id);
        const scopeId = String((config ? parse(config.payload, {}).lorebookScopeId : '') || id);
        const books = this.database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b JOIN scope_books s
            ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY b.name COLLATE NOCASE`).all(scopeId);
        native ||= listArchitectCharacterCards(this.directories);
        const characters = native.cards.flatMap(card => {
            const owners = this.database.prepare("SELECT id FROM chat_owners WHERE kind = 'character' AND external_key IN (?, ?)")
                .all(card.externalKey, `${card.externalKey}.png`);
            if (owners.length !== 1) throw new ChatStateError('Refresh the character reference catalog.', 'MAP_ARCHITECT_CHARACTER_CATALOG_CHANGED', 409);
            return [{ id: owners[0].id, name: card.name, checksum: card.checksum }];
        });
        return { chatId: id, scopeId, revision: expectedRevision, books, characters, issues: native.issues };
    }

    /** First-party worker entrypoint; never exposed as a browser request contract. */
    queueCompanionCommand({ runId, leaseToken }) {
        const { row, policy, progress } = owningCompanionRun(this.database, runId, leaseToken);
        const action = progress?.actions?.[progress.actionIndex];
        const kind = { command_state_tracker: 'state-tracker', command_lorebook_agent: 'lorebook-agent', command_map_updater: 'map-updater' }[action?.name];
        if (progress?.phase !== 'actions' || !kind) throw new ChatStateError('The saved Companion command is invalid.', 'INVALID_COMPANION_ACTION', 409);
        const profile = policy.profiles[kind];
        if (!profile) throw new ChatStateError('No frozen generation profile was supplied for this Companion command.', 'COMPANION_PROFILE_REQUIRED', 409);
        const expectedRevision = JSON.parse(row.input_revisions_json).chat;
        const options = kind === 'map-updater' ? validateManualUpdaterOptions({ instruction: action.instruction })
            : kind === 'state-tracker' ? validateManualTrackerOptions({ mode: 'direct', instruction: action.instruction })
                : validateManualLorebookOptions({ mode: 'direct', instruction: action.instruction });
        return this.#queueManualTask({ chatId: row.chat_id, expectedRevision, mutationId: `companion-command:${runId}:${progress.actionCount}`,
            loadToken: this.#loadToken(row.chat_id, expectedRevision), profileId: profile.id, expectedProfileRevision: profile.revision, kind, intent: options },
        { runId, leaseToken, profile, progress });
    }

    #queueManualTask({ chatId, expectedRevision, mutationId, loadToken, profileId, expectedProfileRevision, kind, intent }, companion = null) {
        const id = String(chatId || '');
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !profileId
            || !Number.isSafeInteger(expectedProfileRevision) || expectedProfileRevision < 1) {
            throw new ChatStateError('Loaded chat and profile revisions are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return this.#mutation({ mutationId, chatId: id,
            payload: { action: kind === 'state-tracker' ? 'tracker.queue' : `${kind}.queue`,
                chatId: id, expectedRevision, profileId, expectedProfileRevision, options: intent },
            apply: () => {
                if (companion) owningCompanionRun(this.database, companion.runId, companion.leaseToken);
                this.#verifyLoadToken(loadToken, id, expectedRevision);
                const chat = this.#chatRow(id);
                if (Number(chat.revision) !== expectedRevision) throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
                this.#assertNoUnresolvedGeneration(id, companion?.runId);
                const profile = companion ? { ...companion.profile, config_json: json(companion.profile.config), secret_refs_json: json(companion.profile.secretRefs) }
                    : this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(profileId);
                if (!profile) throw new ChatStateError('Generation profile not found.', 'GENERATION_PROFILE_NOT_FOUND', 404);
                if (Number(profile.revision) !== expectedProfileRevision) {
                    throw new ChatStateError('The selected generation profile changed. Reload before running the agent.', 'REVISION_CONFLICT', 409);
                }
                const snapshot = { id: profile.id, name: profile.name, provider: profile.provider,
                    revision: Number(profile.revision), config: parse(profile.config_json, {}), secretRefs: parse(profile.secret_refs_json, {}) };
                const plan = kind === 'state-tracker' ? composeManualTrackerPlan(this.database, id, intent)
                    : kind === 'map-evolution' ? composeManualEvolutionPlan(this.database, id, intent)
                        : kind === 'map-updater' ? composeManualUpdaterPlan(this.database, id, intent)
                        : kind === 'world-progression' ? composeManualWorldPlan(this.database, id, intent)
                        : kind === 'map-architect' ? composeManualArchitectPlan(this.database, id, intent, this.directories)
                        : composeManualLorebookPlan(this.database, id, intent);
                const planKey = kind === 'state-tracker' ? 'manualPlan'
                    : kind === 'map-evolution' ? 'manualEvolution' : kind === 'map-updater' ? 'manualUpdater'
                    : kind === 'world-progression' ? 'manualWorld' : kind === 'map-architect' ? 'manualArchitect' : 'manualLorebook';
                const chunks = kind === 'state-tracker' || (kind === 'lorebook-agent' && intent.mode === 'audit') ? plan.chunks.length : 1;
                const components = Object.fromEntries(this.database.prepare(`SELECT component_name, revision, payload FROM multihog_components
                    WHERE (scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config')
                    OR (scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config')`).all(id)
                    .map(row => [row.component_name, { revision: Number(row.revision), value: parse(row.payload, {}) }]));
                const runId = crypto.randomUUID();
                const now = Date.now();
                // Character setup belongs to the campaign even when a greeting already exists.
                const characterSetup = kind === 'state-tracker' && intent.mode === 'character-setup';
                const selected = characterSetup ? null : this.database.prepare(`SELECT s.variant_id FROM chat_messages m
                    JOIN multihog_variant_selection s ON s.message_id = m.message_id
                    WHERE m.chat_id = ? AND coalesce(json_extract(m.payload_json, '$.is_user'), 0) = 0
                    AND coalesce(json_extract(m.payload_json, '$.is_system'), 0) = 0 ORDER BY m.ordinal DESC LIMIT 1`).get(id);
                const inputRevisions = this.#captureGenerationInputRevisions(id, expectedRevision, expectedProfileRevision);
                this.database.prepare(`INSERT INTO multihog_generation_runs(id, chat_id, selected_variant_id, status,
                    profile_snapshot_json, prompt_snapshot_json, input_revisions_json, mutation_id, created_at, updated_at)
                    VALUES (?, ?, ?, 'streaming', ?, ?, ?, ?, ?, ?)`).run(runId, id, selected?.variant_id || null,
                    json(snapshot), json({ mode: 'manual', agentKind: kind, components, [planKey]: plan }),
                    json(inputRevisions), mutationId, now, now);
                let predecessor = null;
                for (let index = 0; index < chunks; index++) {
                    const jobId = crypto.randomUUID();
                    this.database.prepare(`INSERT INTO multihog_generation_jobs(id, run_id, chat_id, kind, required, status,
                        dependencies_json, input_revisions_json, payload_json, attempt_count, created_at, updated_at)
                        VALUES (?, ?, ?, ?, 1, 'queued', ?, ?, ?, 0, ?, ?)`).run(jobId, runId, id, kind,
                        json(predecessor ? [predecessor] : []), json(inputRevisions), json({ manualChunk: index }), now, now);
                    predecessor = jobId;
                }
                recordLifecycleEvent(this.database, { type: 'generation:queued', chatId: id, generationId: runId,
                    variantId: selected?.variant_id || null, chatRevision: expectedRevision, mutationId,
                    payload: { mode: 'manual', kind, chunks }, now });
                if (companion) saveCompanionProgress(this.database, { runId: companion.runId, leaseToken: companion.leaseToken,
                    progress: { ...companion.progress, phase: 'waiting', childRunId: runId } });
                return { runId, chatId: id, revision: expectedRevision, chunks,
                    ...this.#loadResponseIdentity(id, expectedRevision) };
            } });
    }

    queueCompanionPlayerTurn({ runId, leaseToken }) {
        const { row, policy, progress } = owningCompanionRun(this.database, runId, leaseToken);
        const action = progress?.actions?.[progress.actionIndex];
        if (progress?.phase !== 'actions' || action?.name !== 'act_for_user') throw new ChatStateError('The saved Companion player action is invalid.', 'INVALID_COMPANION_ACTION', 409);
        if (!policy.profiles.narrator) throw new ChatStateError('No frozen Narrator profile was supplied.', 'COMPANION_PROFILE_REQUIRED', 409);
        let text = action.action_text;
        if (!text) {
            const choice = policy.choiceSnapshot;
            const message = choice && this.database.prepare('SELECT revision FROM chat_messages WHERE chat_id = ? AND message_id = ?').get(row.chat_id, choice.messageId);
            const selected = choice && this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(choice.messageId)?.variant_id || null;
            if (!message || Number(message.revision) !== choice.messageRevision || selected !== choice.variantId
                || !Number.isSafeInteger(action.choice_index) || !choice.choices[action.choice_index - 1]) throw new ChatStateError('The committed choice is no longer available.', 'COMPANION_CHOICE_CONFLICT', 409);
            text = choice.choices[action.choice_index - 1];
        }
        const expectedRevision = JSON.parse(row.input_revisions_json).chat;
        const profile = structuredClone(policy.profiles.narrator);
        profile.agentProfiles = Object.fromEntries(Object.entries(policy.profiles).filter(([kind]) => isGenerationAgentKind(kind)));
        const result = { action: 'Player turn', success: true, status: 'submitted', terminal: true, message: 'The player turn was committed and queued.' };
        const finished = { ...progress, results: [...progress.results, result] };
        const content = formatPlayerTurnCommentary(action, progress.modelText, finished.results);
        return this.queueGeneration({ chatId: row.chat_id, expectedRevision, loadToken: this.#loadToken(row.chat_id, expectedRevision),
            mutationId: `companion-player:${runId}:${progress.actionCount}`, profileId: profile.id,
            userMessage: { name: policy.playerName, is_user: true, mes: text, extra: { multihogPlayer: true } } },
        { runId, leaseToken, profile, progress: finished, content });
    }

    queueGeneration({ chatId, expectedRevision, mutationId, loadToken, userMessage,
        userMessageId: requestedUserMessageId, mode = 'append', targetMessageId = null,
        profileId = null, agentProfileIds = {}, instruction, continuationPrefix, skipWIAN, speakerAvatar }, companion = null) {
        const id = String(chatId || '');
        if (!Number.isInteger(expectedRevision) || !['append', 'swipe', 'continue', 'reply'].includes(mode)
            || (mode === 'append' && (!userMessage || typeof userMessage !== 'object'))
            || (mode !== 'append' && !(mode === 'reply' && targetMessageId === null)
                && !UUID_PATTERN.test(String(targetMessageId || '')))) {
            throw new ChatStateError('A revision and valid generation target are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        if (!agentProfileIds || typeof agentProfileIds !== 'object' || Array.isArray(agentProfileIds)
            || Object.keys(agentProfileIds).some(kind => !isGenerationAgentKind(kind))) {
            throw new ChatStateError('Agent profile bindings contain an unsupported job kind.', 'INVALID_AGENT_PROFILES', 400);
        }
        if (instruction !== undefined && !validForegroundInstruction(instruction)) {
            throw new ChatStateError('Invalid foreground instruction.', 'INVALID_GENERATION_INSTRUCTION', 400);
        }
        if (continuationPrefix !== undefined && (mode !== 'continue' || !validForegroundInstruction(continuationPrefix))) {
            throw new ChatStateError('Invalid continuation prefix.', 'INVALID_GENERATION_TARGET', 400);
        }
        if (skipWIAN !== undefined && typeof skipWIAN !== 'boolean') {
            throw new ChatStateError('Invalid World Info exclusion option.', 'INVALID_GENERATION_OPTIONS', 400);
        }
        if (speakerAvatar !== undefined && (typeof speakerAvatar !== 'string' || !['append', 'reply'].includes(mode))) {
            throw new ChatStateError('Invalid group speaker request.', 'INVALID_GROUP_SPEAKER', 400);
        }
        const worldInfoOption = skipWIAN ? { skipWIAN } : {};
        const prefixOption = continuationPrefix === undefined ? {} : { continuationPrefix };
        instruction = instruction?.trim();
        const payload = { action: 'generation.queue', chatId: id, expectedRevision, mode, targetMessageId,
            userMessage: mode === 'append' ? userMessage : null,
            userMessageId: requestedUserMessageId ?? null, profileId, agentProfileIds,
            ...prefixOption, ...worldInfoOption,
            ...(speakerAvatar !== undefined ? { speakerAvatar } : {}),
            ...(instruction ? { instruction } : {}),
            ...(companion ? { companionRunId: companion.runId } : {}) };
        const response = this.#mutation({ mutationId, chatId: id, payload, apply: () => {
            // Receipts are checked before this transaction: a retry must not be
            // rejected by its own jobs or allocate a second set of identities.
            this.#verifyLoadToken(loadToken, id, expectedRevision);
            if (companion) owningCompanionRun(this.database, companion.runId, companion.leaseToken);
            assertNoCompanionRun(this.database, id, companion?.runId);
            const chat = this.#chatRow(id);
            if (Number(chat.revision) !== expectedRevision) {
                throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
            }
            const now = Date.now();
            const failed = this.#abortUncommittedFailedRuns(id, now);
            if (failed.length) {
                throw new ChatStateError('Required post-turn work failed.', 'TURN_BARRIER_FAILED', 409, {
                    jobs: failed,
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
            const promptSnapshotJobId = crypto.randomUUID();
            const narratorJobId = crypto.randomUUID();
            let userMessageId = UUID_PATTERN.test(requestedUserMessageId) ? requestedUserMessageId : crypto.randomUUID();
            let assistantMessageId = crypto.randomUUID();
            let targetPayload = null;
            if (mode !== 'append') {
                const target = this.database.prepare(`SELECT message_id, ordinal, payload_json FROM chat_messages
                    WHERE chat_id = ? AND message_id = ?`).get(id, targetMessageId);
                const tail = this.database.prepare('SELECT message_id FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC LIMIT 1')
                    .get(id)?.message_id;
                targetPayload = parse(target?.payload_json, {});
                const emptyReply = mode === 'reply' && targetMessageId === null && !tail;
                if (!emptyReply && (!target || target.message_id !== tail || targetPayload.is_system
                    || (mode !== 'reply' && targetPayload.is_user))) {
                    throw new ChatStateError('Generation requires the latest committed message of the appropriate role.',
                        mode === 'swipe' ? 'INVALID_SWIPE_TARGET' : 'INVALID_GENERATION_TARGET', 409);
                }
                if (mode !== 'reply') assistantMessageId = target.message_id;
                userMessageId = emptyReply ? null : mode === 'reply' && targetPayload.is_user ? target.message_id : this.database.prepare(`SELECT message_id FROM chat_messages
                    WHERE chat_id = ? AND ordinal < ? AND json_extract(payload_json, '$.is_user') = 1
                    ORDER BY ordinal DESC LIMIT 1`).get(id, target.ordinal)?.message_id || null;
            }
            const variantSpeaker = chat.owner_kind === 'group' && ['continue', 'swipe'].includes(mode)
                ? targetPayload : null;
            const groupAvatar = speakerAvatar ?? (variantSpeaker?.original_avatar || undefined);
            const groupSpeaker = groupAvatar === undefined ? null : captureGroupSpeaker(this.userRoot, chat, groupAvatar);
            const draftId = crypto.randomUUID();
            const profile = companion ? { ...companion.profile, config_json: json(companion.profile.config), secret_refs_json: json(companion.profile.secretRefs) }
                : profileId ? this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(profileId) : null;
            if (profileId && !profile) throw new ChatStateError('Generation profile not found.', 'GENERATION_PROFILE_NOT_FOUND', 404);
            const snapshotProfile = row => ({
                id: row.id, name: row.name, provider: row.provider, revision: Number(row.revision),
                config: parse(row.config_json, {}), secretRefs: parse(row.secret_refs_json, {}),
            });
            const profileSnapshot = profile ? {
                id: profile.id, name: profile.name, provider: profile.provider, revision: Number(profile.revision),
                config: parse(profile.config_json, {}), secretRefs: parse(profile.secret_refs_json, {}),
            } : { id: null, name: 'Unconfigured', provider: 'unconfigured', revision: 0, config: {}, secretRefs: {} };
            profileSnapshot.agentProfiles = companion ? structuredClone(companion.profile.agentProfiles) : {};
            for (const [kind, requestedProfileId] of Object.entries(agentProfileIds)) {
                const boundId = String(requestedProfileId || '').trim();
                if (!boundId) continue;
                const row = this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(boundId);
                if (!row) throw new ChatStateError(`Generation profile not found for ${kind}.`,
                    'GENERATION_PROFILE_NOT_FOUND', 404, { kind, profileId: boundId });
                profileSnapshot.agentProfiles[kind] = snapshotProfile(row);
            }
            const rebuildProfile = json(profileSnapshot);
            this.database.prepare(`INSERT INTO multihog_rebuild_profiles(chat_id, profile_json, checksum, updated_at)
                VALUES (?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET profile_json = excluded.profile_json,
                    checksum = excluded.checksum, updated_at = excluded.updated_at`)
                .run(id, rebuildProfile, checksum(rebuildProfile), now);
            let storedUserMessage = null;
            if (mode === 'append') {
                const ordinal = Number(this.database.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS ordinal
                    FROM chat_messages WHERE chat_id = ?`).get(id).ordinal);
                storedUserMessage = { ...userMessage, send_date: userMessage.send_date ?? now };
                this.#insertMessage(id, userMessageId, ordinal, storedUserMessage, now);
            }
            const nextRevision = expectedRevision + 1;
            const groupVariantName = !groupSpeaker ? variantSpeaker?.name : undefined;
            const narratorName = resolveNarratorName({ profile: profileSnapshot, promptSnapshot: {
                groupSpeaker, groupVariantName, character: loadCharacter(this.userRoot, chat.owner_kind, chat.owner_key),
            } });
            const continuation = mode === 'continue' ? targetPayload : null;
            const draftPayload = {
                ...continuation,
                name: narratorName,
                mes: continuationPrefix ?? continuation?.mes ?? '',
                extra: { ...continuation?.extra, streaming: true },
            };
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            this.database.prepare(`INSERT INTO chat_stream_drafts(
                draft_id, chat_id, message_id, mode, payload_json, draft_revision, base_chat_revision, updated_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
                .run(draftId, id, assistantMessageId, mode === 'reply' ? 'append' : mode, json(draftPayload), nextRevision, now);
            if (companion) finishCompanionRun(this.database, { runId: companion.runId, leaseToken: companion.leaseToken,
                content: companion.content, progress: companion.progress, generationRunId: runId, mutationId });
            const inputRevisions = this.#captureGenerationInputRevisions(id, nextRevision, profile?.revision);
            const promptSnapshot = { status: 'pending', chatId: id, chatRevision: nextRevision,
                mode, targetMessageId: mode !== 'append' ? targetMessageId : null, inputRevisions, narratorName,
                ...(groupSpeaker ? { groupSpeaker } : {}),
                ...(groupVariantName ? { groupVariantName } : {}),
                ...prefixOption, ...worldInfoOption, ...(instruction ? { instruction } : {}) };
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
            ) VALUES (?, ?, ?, 'prompt-snapshot', 1, 'queued', ?, ?, '{}', 0, ?, ?)`)
                .run(promptSnapshotJobId, runId, id, json([prePromptJobId]), json(inputRevisions), now, now);
            this.database.prepare(`INSERT INTO multihog_generation_jobs(
                id, run_id, chat_id, kind, required, status, dependencies_json, input_revisions_json,
                payload_json, attempt_count, created_at, updated_at
            ) VALUES (?, ?, ?, 'narrator', 1, 'queued', ?, ?, '{}', 0, ?, ?)`)
                .run(narratorJobId, runId, id, json([promptSnapshotJobId]), json(inputRevisions), now, now);
            this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, message_id, generation_id, chat_revision,
                component_revisions_json, mutation_id, payload_json, committed_at
            ) VALUES ('generation:queued', ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, userMessageId, runId, nextRevision, json(inputRevisions), mutationId,
                    json({ prePromptJobId, promptSnapshotJobId, narratorJobId, draftId }), now);
            return { chatId: id, revision: nextRevision, runId, prePromptJobId, promptSnapshotJobId, narratorJobId, draftId,
                userMessageId, assistantMessageId, mode, inputRevisions, status: 'queued',
                ...(storedUserMessage ? { userMessage: { message_id: userMessageId, ...storedUserMessage } } : {}) };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    #prepareSwipeState({ chatId, ordinal, outgoingVariantId, incomingVariantId, now }) {
        const unchanged = { componentRevisions: {}, loreChanged: false, profile: null };
        if (!outgoingVariantId || outgoingVariantId === incomingVariantId) return unchanged;

        const historical = Boolean(this.database.prepare('SELECT 1 FROM chat_messages WHERE chat_id = ? AND ordinal > ? LIMIT 1')
            .get(chatId, ordinal));
        if (!historical && !variantEffectNeedsRebuild(this.database, incomingVariantId)) {
            return { ...applyVariantDerivedState(this.database, {
                chatId, outgoingVariantId, incomingVariantId, allowAlreadyReverted: true, now,
            }), profile: null };
        }
        const affectsTimeline = this.database.prepare(`SELECT 1 FROM multihog_variant_effect_sets e
            JOIN multihog_message_variants v ON v.id = e.variant_id JOIN chat_messages m ON m.message_id = v.message_id
            WHERE m.chat_id = ? AND m.ordinal >= ? LIMIT 1`).get(chatId, ordinal);
        if (!affectsTimeline) return unchanged;

        const profile = rebuildProfile(this.database, chatId);
        const derived = historical
            ? rewindDerivedTimeline(this.database, { chatId, ordinal, now })
            : applyVariantDerivedState(this.database, {
                chatId, outgoingVariantId, incomingVariantId: null, allowAlreadyReverted: true, now,
            });
        return { ...derived, profile };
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
            this.#assertNoUnresolvedGeneration(id);
            const variant = this.database.prepare(`SELECT v.*, m.ordinal FROM multihog_message_variants v
                JOIN chat_messages m ON m.message_id = v.message_id
                LEFT JOIN multihog_variant_tombstones t ON t.variant_id = v.id
                WHERE v.id = ? AND v.message_id = ? AND v.chat_id = ? AND t.variant_id IS NULL`)
                .get(String(variantId || ''), String(messageId || ''), id);
            if (!variant) throw new ChatStateError('Message variant not found.', 'MESSAGE_VARIANT_NOT_FOUND', 404);
            const mappedSlot = this.database.prepare(`SELECT swipe_id FROM multihog_variant_slots
                WHERE variant_id = ?`).get(variantId);
            if (!mappedSlot && this.database.prepare(`SELECT 1 FROM multihog_variant_tombstones t
                JOIN multihog_message_variants v ON v.id = t.variant_id WHERE v.message_id = ? LIMIT 1`)
                .get(messageId)) {
                throw new ChatStateError('An archived swipe cannot be selected after swipe deletion.',
                    'MESSAGE_VARIANT_NOT_FOUND', 404);
            }
            const targetSwipeId = mappedSlot?.swipe_id ?? Number(parse(variant.payload_json, {})?.swipe_id ?? 0);
            if (!Number.isSafeInteger(targetSwipeId) || targetSwipeId < 0
                || !this.database.prepare(`SELECT 1 FROM multihog_variant_slots
                    WHERE message_id = ? AND swipe_id = ?`).get(messageId, targetSwipeId)) {
                throw new ChatStateError('Message variant has no current swipe slot.', 'MESSAGE_VARIANT_NOT_FOUND', 404);
            }
            const now = Date.now();
            const outgoingVariantId = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
                .get(messageId)?.variant_id || null;
            const ordinal = Number(variant.ordinal);
            const derived = this.#prepareSwipeState({ chatId: id, ordinal, outgoingVariantId, incomingVariantId: variantId, now });
            const messagePayload = parse(variant.payload_json, {});
            const currentPayload = parse(this.database.prepare('SELECT payload_json FROM chat_messages WHERE chat_id = ? AND message_id = ?')
                .get(id, messageId)?.payload_json, {});
            // The immutable variant records the reply. Swipe slots and shared UI arrays
            // may have changed since its creation, including through deletion.
            if (Array.isArray(currentPayload.swipes)) {
                messagePayload.swipes = currentPayload.swipes;
                messagePayload.swipe_info = currentPayload.swipe_info;
            }
            messagePayload.swipe_id = targetSwipeId;
            const serializedMessage = json(messagePayload);
            this.database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?, search_text = ?,
                speaker = ?, revision = revision + 1, updated_at = ? WHERE message_id = ? AND chat_id = ?`)
                .run(serializedMessage, checksum(serializedMessage), messageSearchText(messagePayload),
                    String(messagePayload.name || ''), now, messageId, id);
            this.database.prepare(`INSERT INTO multihog_variant_selection(message_id, variant_id, revision, selected_at)
                VALUES (?, ?, 1, ?) ON CONFLICT(message_id) DO UPDATE SET variant_id = excluded.variant_id,
                    revision = multihog_variant_selection.revision + 1, selected_at = excluded.selected_at`)
                .run(messageId, variantId, now);
            this.database.prepare(`UPDATE multihog_variant_slots SET variant_id = ?
                WHERE message_id = ? AND swipe_id = ?`).run(variantId, messageId, targetSwipeId);
            this.database.prepare(`UPDATE multihog_variant_effect_sets SET selected = CASE WHEN variant_id = ? THEN 1 ELSE 0 END,
                updated_at = ? WHERE variant_id IN (SELECT id FROM multihog_message_variants WHERE message_id = ?)`)
                .run(variantId, now, messageId);
            const nextRevision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(nextRevision, now, id);
            const rebuild = derived.profile ? queueDerivedRebuild(this.database, {
                chatId: id, ordinal, revision: nextRevision, profile: derived.profile, mutationId, now,
            }) : null;
            this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, message_id, variant_id, chat_revision,
                component_revisions_json, mutation_id, payload_json, committed_at
            ) VALUES ('message:variant-selected', ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, messageId, variantId, nextRevision, json(derived.componentRevisions), mutationId,
                    json({ loreChanged: derived.loreChanged, rebuild }), now);
            return { chatId: id, messageId, variantId, revision: nextRevision,
                message: { message_id: messageId, ...messagePayload },
                componentRevisions: derived.componentRevisions, loreChanged: derived.loreChanged, rebuild };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    deleteMessageVariant({ chatId, messageId, variantId, expectedRevision, loadToken, mutationId }) {
        const id = String(chatId || '');
        this.#verifyLoadToken(loadToken, id, expectedRevision);
        const payload = { action: 'message.variant.delete', chatId: id, messageId, variantId, expectedRevision };
        const response = this.#mutation({ mutationId, chatId: id, payload, apply: () => {
            const chat = this.#chatRow(id);
            if (Number(chat.revision) !== expectedRevision) {
                throw new ChatRevisionConflictError(expectedRevision, Number(chat.revision));
            }
            this.#assertNoUnresolvedGeneration(id);
            const message = this.database.prepare(`SELECT ordinal, payload_json FROM chat_messages
                WHERE chat_id = ? AND message_id = ?`).get(id, String(messageId || ''));
            if (!message) throw new ChatStateError('Message not found.', 'MESSAGE_NOT_FOUND', 404);
            const current = parse(message.payload_json, {});
            const slots = this.database.prepare(`SELECT s.swipe_id AS swipeId, s.variant_id AS variantId,
                v.payload_json AS payloadJson FROM multihog_variant_slots s
                JOIN multihog_message_variants v ON v.id = s.variant_id
                WHERE s.message_id = ? AND v.chat_id = ? ORDER BY s.swipe_id`).all(messageId, id);
            const deleted = slots.find(slot => slot.variantId === variantId);
            if (!deleted) throw new ChatStateError('Message variant not found.', 'MESSAGE_VARIANT_NOT_FOUND', 404);
            if (slots.length <= 1) throw new ChatStateError('The final swipe cannot be deleted.', 'LAST_MESSAGE_VARIANT', 409);
            if (!Array.isArray(current.swipes) || current.swipes.length !== slots.length
                || slots.some((slot, index) => slot.swipeId !== index)) {
                throw new ChatStateError('Swipe slots do not match the saved message. Reload before deleting.',
                    'VARIANT_SLOT_CONFLICT', 409);
            }
            const selectedVariantId = this.database.prepare(`SELECT variant_id FROM multihog_variant_selection
                WHERE message_id = ?`).get(messageId)?.variant_id;
            const selectedIndex = slots.findIndex(slot => slot.variantId === selectedVariantId);
            if (selectedIndex < 0) throw new ChatStateError('The selected swipe has no slot.', 'VARIANT_SLOT_CONFLICT', 409);
            const remaining = slots.filter(slot => slot.variantId !== variantId);
            const nextIndex = deleted.swipeId === selectedIndex
                ? Math.min(deleted.swipeId, remaining.length - 1)
                : selectedIndex - Number(deleted.swipeId < selectedIndex);
            const nextVariantId = remaining[nextIndex].variantId;
            const now = Date.now();
            const ordinal = Number(message.ordinal);
            const derived = this.#prepareSwipeState({
                chatId: id, ordinal, outgoingVariantId: selectedVariantId, incomingVariantId: nextVariantId, now,
            });
            const nextPayload = nextVariantId === selectedVariantId ? { ...current }
                : parse(remaining[nextIndex].payloadJson, {});
            nextPayload.swipes = [...current.swipes];
            nextPayload.swipes.splice(deleted.swipeId, 1);
            if (Array.isArray(current.swipe_info)) {
                nextPayload.swipe_info = [...current.swipe_info];
                nextPayload.swipe_info.splice(deleted.swipeId, 1);
            }
            nextPayload.swipe_id = nextIndex;
            const serialized = json(nextPayload);
            this.database.prepare(`UPDATE chat_messages SET payload_json = ?, payload_checksum = ?, search_text = ?,
                speaker = ?, revision = revision + 1, updated_at = ? WHERE chat_id = ? AND message_id = ?`)
                .run(serialized, checksum(serialized), messageSearchText(nextPayload),
                    String(nextPayload.name || ''), now, id, messageId);
            this.database.prepare(`DELETE FROM multihog_variant_slots WHERE message_id = ? AND variant_id = ?`)
                .run(messageId, variantId);
            this.database.prepare(`INSERT INTO multihog_variant_tombstones(variant_id, deleted_at)
                VALUES (?, ?)`).run(variantId, now);
            // Deleted swipe effects are no longer selectable and need not consume
            // the bounded non-selected effect budget.
            this.database.prepare(`DELETE FROM multihog_variant_effect_sets WHERE variant_id = ?`)
                .run(variantId);
            const shift = this.database.prepare(`UPDATE multihog_variant_slots SET swipe_id = ?
                WHERE message_id = ? AND variant_id = ?`);
            for (let index = deleted.swipeId; index < remaining.length; index++) {
                shift.run(index, messageId, remaining[index].variantId);
            }
            if (nextVariantId !== selectedVariantId) {
                this.database.prepare(`UPDATE multihog_variant_selection SET variant_id = ?,
                    revision = revision + 1, selected_at = ? WHERE message_id = ?`)
                    .run(nextVariantId, now, messageId);
                this.database.prepare(`UPDATE multihog_variant_effect_sets
                    SET selected = CASE WHEN variant_id = ? THEN 1 ELSE 0 END, updated_at = ?
                    WHERE variant_id IN (SELECT id FROM multihog_message_variants WHERE message_id = ?)`)
                    .run(nextVariantId, now, messageId);
            }
            const revision = expectedRevision + 1;
            this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                .run(revision, now, id);
            const rebuild = derived.profile ? queueDerivedRebuild(this.database, {
                chatId: id, ordinal, revision, profile: derived.profile, mutationId, now,
            }) : null;
            if (nextVariantId !== selectedVariantId) {
                recordLifecycleEvent(this.database, { type: 'message:variant-selected', chatId: id,
                    messageId, variantId: nextVariantId, chatRevision: revision,
                    componentRevisions: derived.componentRevisions, mutationId,
                    payload: { deletedVariantId: variantId, rebuild } });
            }
            return { chatId: id, messageId, variantId: nextVariantId, deletedVariantId: variantId,
                revision, message: { message_id: messageId, ...nextPayload },
                componentRevisions: derived.componentRevisions, loreChanged: derived.loreChanged, rebuild };
        } });
        this.#projectSafely(id);
        return { ...response, ...this.#loadResponseIdentity(id, response.revision), projection: this.#projectionStatus(id) };
    }

    finalizeGeneration({ runId, jobId, leaseToken, mutationId, payload: assistantPayload, interruptMessages = null }) {
        if (!assistantPayload || typeof assistantPayload !== 'object') {
            throw new ChatStateError('A complete assistant payload is required.', 'INVALID_GENERATION_RESULT', 400);
        }
        const initialRun = this.database.prepare('SELECT chat_id FROM multihog_generation_runs WHERE id = ?').get(String(runId || ''));
        if (!initialRun) throw new ChatStateError('Generation run not found.', 'GENERATION_RUN_NOT_FOUND', 404);
        const { interruptMessages: payloadInterrupts, ...cleanAssistantPayload } = assistantPayload;
        const response = this.#mutation({ mutationId, chatId: initialRun.chat_id,
            payload: { action: 'generation.finalize', runId, jobId, assistantPayload: cleanAssistantPayload }, apply: () => {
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
                const draftInterrupts = parse(draft.payload_json, {}).interruptMessages;
                const interrupts = Array.isArray(interruptMessages) && interruptMessages.length
                    ? interruptMessages
                    : Array.isArray(payloadInterrupts) && payloadInterrupts.length
                        ? payloadInterrupts
                        : Array.isArray(draftInterrupts) ? draftInterrupts : [];
                const existingAssistant = this.database.prepare('SELECT message_id, ordinal, payload_json FROM chat_messages WHERE message_id = ? AND chat_id = ?')
                    .get(run.assistant_message_id, chat.id);
                if (['swipe', 'continue'].includes(draft.mode) && !existingAssistant) {
                    throw new ChatStateError('The original assistant message is missing.', 'INVALID_SWIPE_TARGET', 409);
                }
                const isNewSwipe = draft.mode === 'swipe';
                let derived;
                if (isNewSwipe) {
                    const outgoingVariantId = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
                        .get(run.assistant_message_id)?.variant_id || null;
                    derived = applyVariantDerivedState(this.database, {
                        chatId: chat.id, outgoingVariantId, incomingVariantId: null, allowAlreadyReverted: true, now,
                    });
                }
                if (existingAssistant) {
                    if (interrupts.length) {
                        const existingOrdinal = Number(existingAssistant.ordinal);
                        const trailing = this.database.prepare('SELECT message_id, ordinal FROM chat_messages WHERE chat_id = ? AND ordinal >= ? ORDER BY ordinal DESC')
                            .all(chat.id, existingOrdinal);
                        const bump = this.database.prepare('UPDATE chat_messages SET ordinal = ? WHERE chat_id = ? AND message_id = ?');
                        for (const row of trailing) bump.run(Number(row.ordinal) + interrupts.length, chat.id, row.message_id);
                        for (const [offset, msg] of interrupts.entries()) {
                            const msgId = UUID_PATTERN.test(msg?.message_id) ? msg.message_id : crypto.randomUUID();
                            this.#insertMessage(chat.id, msgId, existingOrdinal + offset, msg, now);
                        }
                    }
                    let committedPayload = cleanAssistantPayload;
                    if (['swipe', 'continue'].includes(draft.mode)) {
                        const previous = parse(existingAssistant.payload_json, {});
                        const swipes = Array.isArray(previous.swipes) && previous.swipes.length
                            ? previous.swipes.slice() : [String(previous.mes || '')];
                        const swipeInfo = Array.isArray(previous.swipe_info) ? previous.swipe_info.slice() : [];
                        while (swipeInfo.length < swipes.length) swipeInfo.push({ extra: {} });
                        committedPayload = { ...previous, ...cleanAssistantPayload, swipe_id: swipes.length,
                            swipes: [...swipes, String(cleanAssistantPayload.mes || '')],
                            swipe_info: [...swipeInfo, {
                                send_date: cleanAssistantPayload.send_date ?? now,
                                gen_started: cleanAssistantPayload.gen_started,
                                gen_finished: cleanAssistantPayload.gen_finished,
                                extra: cleanAssistantPayload.extra || {},
                            }] };
                    }
                    this.#replaceMessage(chat.id, run.assistant_message_id, committedPayload, now, { inheritEffects: !isNewSwipe });
                }
                else {
                    let ordinal = Number(this.database.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS ordinal
                        FROM chat_messages WHERE chat_id = ?`).get(chat.id).ordinal);
                    for (const msg of interrupts) {
                        const msgId = UUID_PATTERN.test(msg?.message_id) ? msg.message_id : crypto.randomUUID();
                        this.#insertMessage(chat.id, msgId, ordinal++, msg, now);
                    }
                    this.#insertMessage(chat.id, run.assistant_message_id, ordinal, cleanAssistantPayload, now);
                }
                const selected = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
                    .get(run.assistant_message_id);
                this.database.prepare('UPDATE multihog_message_variants SET source_run_id = ? WHERE id = ?')
                    .run(runId, selected.variant_id);
                promoteNarratorToolEffects(this.database, { runId, chatId: chat.id, variantId: selected.variant_id, now });
                this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(draft.draft_id);
                const nextRevision = Number(chat.revision) + 1;
                this.database.prepare(`UPDATE chats SET revision = ?, projection_dirty = 1, updated_at = ? WHERE id = ?`)
                    .run(nextRevision, now, chat.id);
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded', output_json = ?,
                    lease_token = NULL, lease_expires_at = NULL, error_json = NULL, updated_at = ?, completed_at = ?
                    WHERE id = ?`).run(json({ messageId: run.assistant_message_id, variantId: selected.variant_id }), now, now, job.id);
                const jobIds = queuePostTurnPipeline(this.database, { runId, chatId: chat.id,
                    inputRevisions: run.input_revisions_json, predecessorJobId: job.id, now });
                this.database.prepare(`UPDATE multihog_generation_runs SET status = 'streaming',
                    selected_variant_id = ?, draft_id = NULL, updated_at = ? WHERE id = ?`)
                    .run(selected.variant_id, now, runId);
                this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                    event_type, chat_id, message_id, variant_id, generation_id, chat_revision,
                    component_revisions_json, mutation_id, payload_json, committed_at
                ) VALUES ('generation:finalized', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                    .run(chat.id, run.assistant_message_id, selected.variant_id, runId, nextRevision,
                        run.input_revisions_json, mutationId, json({ jobs: jobIds }), now);
                if (derived && (derived.loreChanged || Object.keys(derived.componentRevisions).length)) {
                    recordLifecycleEvent(this.database, { type: 'message:variant-selected', chatId: chat.id,
                        messageId: run.assistant_message_id, variantId: selected.variant_id, generationId: runId,
                        chatRevision: nextRevision, mutationId, now, ...derived, payload: { loreChanged: derived.loreChanged } });
                }
                return { chatId: chat.id, revision: nextRevision, runId, messageId: run.assistant_message_id,
                    variantId: selected.variant_id, status: 'streaming', jobs: jobIds, ...(derived || {}) };
            } });
        this.#projectSafely(response.chatId);
        return { ...response, ...this.#loadResponseIdentity(response.chatId, response.revision),
            projection: this.#projectionStatus(response.chatId) };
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

    mutationStatus(mutationId) {
        const row = this.database.prepare(`SELECT response_json, committed_at FROM chat_mutation_receipts WHERE mutation_id = ?`)
            .get(String(mutationId || ''));
        return row ? { committed: true, committedAt: Number(row.committed_at), result: parse(row.response_json, {}) }
            : { committed: false };
    }

    search(query, { chatId, kind, limit = 50 } = {}) {
        const tokens = String(query || '').normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) || [];
        if (!tokens.length) return [];
        const ftsQuery = tokens.map(token => `"${token.replaceAll('"', '""')}"*`).join(' AND ');
        /** @type {(string|number)[]} */
        const values = [ftsQuery];
        if (chatId) values.push(chatId);
        if (kind) values.push(kind);
        values.push(Math.min(200, limit));
        return this.database.prepare(`SELECT m.chat_id AS chatId, m.message_id AS messageId, m.ordinal,
            m.payload_json AS payloadJson, bm25(chat_message_fts) AS score
            FROM chat_message_fts JOIN chat_messages m ON m.row_id = chat_message_fts.rowid
            JOIN chats c ON c.id = m.chat_id
            JOIN chat_owners o ON o.id = c.owner_id
            WHERE chat_message_fts MATCH ? AND c.deleted_at IS NULL ${chatId ? 'AND m.chat_id = ?' : ''}
                ${kind ? 'AND o.kind = ?' : ''}
            ORDER BY score LIMIT ?`).all(...values)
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
            if (row.projection_dirty || row.projected_revision !== row.revision || row.projection_checksum !== digest) {
                this.#mutation({ mutationId: `chat-projection:${crypto.randomUUID()}`, chatId,
                    payload: { action: 'chat.projection', chatId, revision: row.revision, checksum: digest }, apply: () => {
                        this.database.prepare(`UPDATE chats SET projection_dirty = 0, projected_revision = revision,
                            projection_checksum = ? WHERE id = ? AND revision = ?`).run(digest, chatId, row.revision);
                        return { chatId, projectedRevision: row.revision, checksum: digest };
                    } });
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
                this.#mutation({ mutationId: `chat-projection-delete:${crypto.randomUUID()}`,
                    payload: { action: 'chat.projection.delete', path: row.projection_path }, apply: () => {
                        this.database.prepare('DELETE FROM chat_projection_tombstones WHERE projection_path = ?').run(row.projection_path);
                        return { removed: row.projection_path };
                    } });
            } catch (error) {
                this.projectionError = error;
            }
        }
    }

    reconcileProjections() {
        this.#processProjectionTombstones();
        for (const row of this.database.prepare('SELECT * FROM chats WHERE deleted_at IS NULL').all()) {
            const target = this.#projectionPath(row);
            let current = false;
            try {
                current = !row.projection_dirty && row.projected_revision === row.revision
                    && checksum(fs.readFileSync(target, 'utf8')) === row.projection_checksum;
            } catch { /* A missing or unreadable compatibility projection must be regenerated. */ }
            if (!current) this.#projectSafely(row.id);
        }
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
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM chat_mutation_receipts').get().count),
            commitSequence: Number(this.database.prepare('SELECT coalesce(max(sequence), 0) AS sequence FROM user_commit_ledger').get().sequence),
            projectionBytes: directoryBytes(this.directories.chats) + directoryBytes(this.directories.groupChats),
            backupBytes: directoryBytes(path.join(this.userRoot, 'backups', 'user-state')),
            projectionError: this.projectionError?.message || null,
            recovery: this.redo.getStatus(),
        };
    }
}

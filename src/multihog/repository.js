import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
    MULTIHOG_COMPONENTS,
    splitCampaignComponents,
} from '../../public/scripts/multihog/schema-registry.js';
import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';
import { userStateDatabasePath } from '../user-state/paths.js';
import {
    MultihogMutationReuseError,
    MultihogRevisionConflictError,
    MultihogStateError,
} from './errors.js';

const GLOBAL_SCOPE = 'global';
const CAMPAIGN_SCOPE = 'campaign';
const GLOBAL_SCOPE_ID = 'current';
const RECEIPT_LIMIT = 1_000;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const EVENT_LIMIT = 2_000;
const MAX_COMPONENT_BYTES = 16 * 1024 * 1024;
const RECOVERY_TABLES = Object.freeze([
    'multihog_components', 'multihog_mutation_receipts', 'multihog_lifecycle_events',
    'user_commit_ledger',
]);

function serialize(value) {
    return JSON.stringify(value ?? null);
}

function checksum(value) {
    return crypto.createHash('sha256').update(typeof value === 'string' ? value : serialize(value)).digest('hex');
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function parse(value, fallback = null) {
    try { return JSON.parse(value); } catch { return fallback; }
}

function componentRow(row) {
    if (!row) return null;
    return {
        scope: row.scope_type,
        scopeId: row.scope_id,
        component: row.component_name,
        revision: Number(row.revision),
        value: parse(row.payload, {}),
        checksum: row.checksum,
        mutationId: row.mutation_id,
        updatedAt: Number(row.updated_at),
    };
}

function validComponent(scope, component) {
    if (scope === GLOBAL_SCOPE) return component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG;
    return scope === CAMPAIGN_SCOPE && Object.values(MULTIHOG_COMPONENTS)
        .filter(value => value !== MULTIHOG_COMPONENTS.GLOBAL_CONFIG).includes(component);
}

function pathParts(value) {
    const parts = String(value || '').split('.').filter(Boolean);
    if (!parts.length || parts.some(part => ['__proto__', 'prototype', 'constructor'].includes(part))) {
        throw new MultihogStateError('A safe component path is required.', 'INVALID_COMPONENT_PATH', 400);
    }
    return parts;
}

function getPath(target, parts) {
    return parts.reduce((value, key) => value?.[key], target);
}

function setPath(target, parts, value) {
    let cursor = target;
    for (const key of parts.slice(0, -1)) {
        if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {};
        cursor = cursor[key];
    }
    cursor[parts.at(-1)] = clone(value);
}

function deletePath(target, parts) {
    let cursor = target;
    for (const key of parts.slice(0, -1)) {
        if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) return;
        cursor = cursor[key];
    }
    delete cursor[parts.at(-1)];
}

function applyOperations(current, operations) {
    const value = clone(current || {});
    for (const operation of operations) {
        if (!operation || typeof operation !== 'object') {
            throw new MultihogStateError('Every component operation must be an object.', 'INVALID_OPERATION', 400);
        }
        const parts = pathParts(operation.path);
        if (operation.type === 'set') {
            setPath(value, parts, operation.value);
            continue;
        }
        if (operation.type === 'delete') {
            deletePath(value, parts);
            continue;
        }
        if (operation.type === 'collection.append') {
            const existing = getPath(value, parts);
            const items = Array.isArray(existing) ? existing.slice() : [];
            items.push(clone(operation.value));
            const maxItems = Number(operation.maxItems);
            if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 1_000) {
                throw new MultihogStateError('collection.append requires maxItems between 1 and 1000.', 'INVALID_COLLECTION_LIMIT', 400);
            }
            setPath(value, parts, items.slice(-maxItems));
            continue;
        }
        throw new MultihogStateError(`Unsupported component operation: ${operation.type}`, 'INVALID_OPERATION', 400);
    }
    return value;
}

export class MultihogRepository {
    constructor(userRoot, options = {}) {
        this.userRoot = userRoot;
        this.databasePath = options.databasePath || userStateDatabasePath(userRoot);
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
            this.database.exec('PRAGMA busy_timeout = 5000');
            this.database.exec('PRAGMA wal_autocheckpoint = 256');
            this.database.exec('PRAGMA journal_size_limit = 33554432');
            this.#createPreMigrationBackupIfNeeded();
            this.#migrateSchema();
            this.#migrateLegacyDocuments();
            this.assertHealthy();
        } catch (error) {
            try { this.database.close(); } catch { /* already closed */ }
            throw error;
        }
    }

    #createPreMigrationBackupIfNeeded() {
        const migrated = this.database.prepare(`SELECT value FROM app_metadata
            WHERE key = 'multihog-first-party-schema-version'`).get()?.value;
        if (Number(migrated || 0) >= 1) return;
        const directory = path.join(this.userRoot, 'backups', 'user-state');
        fs.mkdirSync(directory, { recursive: true });
        const destination = path.join(directory, 'user-state-pre-stage-1d.sqlite3');
        if (fs.existsSync(destination)) return;
        this.database.exec('PRAGMA wal_checkpoint(FULL)');
        this.database.prepare('VACUUM INTO ?').run(destination);
        const verification = new DatabaseSync(destination, { readOnly: true });
        try {
            const failures = verification.prepare('PRAGMA quick_check').all()
                .filter(row => Object.values(row)[0] !== 'ok');
            if (failures.length) throw new MultihogStateError('Stage 1D backup verification failed.', 'BACKUP_VERIFICATION_FAILED', 503);
        } finally {
            verification.close();
        }
    }

    #migrateSchema() {
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS multihog_components (
                scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'campaign')),
                scope_id TEXT NOT NULL,
                component_name TEXT NOT NULL,
                revision INTEGER NOT NULL CHECK (revision > 0),
                payload TEXT NOT NULL CHECK (json_valid(payload)),
                checksum TEXT NOT NULL,
                mutation_id TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (scope_type, scope_id, component_name),
                CHECK ((scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config')
                    OR (scope_type = 'campaign' AND component_name != 'global-config'))
            ) STRICT;
            CREATE INDEX IF NOT EXISTS multihog_components_scope
                ON multihog_components(scope_type, scope_id, component_name);
            CREATE TABLE IF NOT EXISTS multihog_mutation_receipts (
                mutation_id TEXT PRIMARY KEY,
                scope_type TEXT NOT NULL,
                scope_id TEXT NOT NULL,
                component_name TEXT NOT NULL,
                request_checksum TEXT NOT NULL,
                expected_revision INTEGER NOT NULL,
                response_json TEXT NOT NULL CHECK (json_valid(response_json)),
                committed_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS multihog_receipts_time ON multihog_mutation_receipts(committed_at);
            CREATE TABLE IF NOT EXISTS multihog_lifecycle_events (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL,
                chat_id TEXT,
                message_id TEXT,
                variant_id TEXT,
                generation_id TEXT,
                chat_revision INTEGER,
                component_revisions_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(component_revisions_json)),
                mutation_id TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
                committed_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS multihog_events_chat ON multihog_lifecycle_events(chat_id, sequence DESC);
        `);
    }

    #migrateLegacyDocuments() {
        const completed = this.database.prepare(`SELECT value FROM app_metadata
            WHERE key = 'multihog-first-party-schema-version'`).get()?.value;
        if (Number(completed || 0) >= 1) return;
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const count = Number(this.database.prepare('SELECT count(*) AS count FROM multihog_components').get().count);
            if (count) throw new MultihogStateError('First-party Multihog component migration is incomplete.', 'MIGRATION_CONFLICT', 503);
            const insert = this.database.prepare(`INSERT INTO multihog_components(
                scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
            const global = this.database.prepare(`SELECT revision, payload FROM documents
                WHERE document_type = 'multihog-global' AND document_key = 'current'`).get();
            const globalPayload = global?.payload || '{}';
            insert.run(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
                Number(global?.revision || 1), globalPayload, checksum(globalPayload), 'stage-1d:migrate:global', now);
            const campaigns = this.database.prepare(`SELECT document_key, revision, payload FROM documents
                WHERE document_type = 'multihog-campaign' ORDER BY document_key`).all();
            for (const campaign of campaigns) {
                const components = splitCampaignComponents(parse(campaign.payload, {}));
                for (const [component, value] of Object.entries(components)) {
                    const payload = serialize(value);
                    insert.run(CAMPAIGN_SCOPE, campaign.document_key, component,
                        Number(campaign.revision), payload, checksum(payload),
                        `stage-1d:migrate:${campaign.document_key}:${component}`, now);
                }
            }
            this.database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('multihog-first-party-schema-version', '1')
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
            this.database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('multihog-first-party-migration', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(serialize({
                completedAt: now,
                globalRevision: Number(global?.revision || 0),
                campaigns: campaigns.length,
            }));
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    close() {
        this.database.close();
    }

    assertHealthy() {
        const failures = this.database.prepare('PRAGMA quick_check').all()
            .filter(row => Object.values(row)[0] !== 'ok');
        if (failures.length) throw new MultihogStateError(`SQLite quick_check failed: ${serialize(failures)}`, 'DATABASE_CORRUPT', 503);
    }

    #assertTarget(scope, scopeId, component) {
        if (!validComponent(scope, component)) {
            throw new MultihogStateError('Invalid Multihog component target.', 'INVALID_COMPONENT', 400);
        }
        if (scope === GLOBAL_SCOPE && scopeId !== GLOBAL_SCOPE_ID) {
            throw new MultihogStateError('Global state must use the current scope.', 'INVALID_SCOPE', 400);
        }
        if (scope === CAMPAIGN_SCOPE) {
            if (!scopeId) throw new MultihogStateError('chatId is required.', 'CHAT_ID_REQUIRED', 400);
            const chat = this.database.prepare('SELECT deleted_at FROM chats WHERE id = ?').get(scopeId);
            if (!chat || chat.deleted_at !== null) throw new MultihogStateError('Chat not found.', 'CHAT_NOT_FOUND', 404);
        }
    }

    getComponent(scope, scopeId, component) {
        this.#assertTarget(scope, scopeId, component);
        return componentRow(this.database.prepare(`SELECT * FROM multihog_components
            WHERE scope_type = ? AND scope_id = ? AND component_name = ?`).get(scope, scopeId, component)) || {
            scope, scopeId, component, revision: 0, value: {}, checksum: checksum('{}'), mutationId: null, updatedAt: 0,
        };
    }

    bootstrap(chatId = '') {
        const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
        const campaign = {};
        if (chatId) {
            for (const component of Object.values(MULTIHOG_COMPONENTS)) {
                if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG) continue;
                campaign[component] = this.getComponent(CAMPAIGN_SCOPE, chatId, component);
            }
        }
        return {
            global,
            campaign,
            chatId: chatId || null,
            schemaVersion: 1,
            summary: {
                campaignCount: Number(this.database.prepare(`SELECT count(DISTINCT scope_id) AS count
                    FROM multihog_components WHERE scope_type = 'campaign'`).get().count),
            },
        };
    }

    commitComponent({ scope, scopeId, component, expectedRevision, mutationId, operations }) {
        this.#assertTarget(scope, scopeId, component);
        if (!mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0 || !Array.isArray(operations) || !operations.length) {
            throw new MultihogStateError('A mutationId, expectedRevision, and operations are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const request = { scope, scopeId, component, expectedRevision, operations };
        const requestChecksum = checksum(request);
        const now = Date.now();
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        const sequence = recovery?.reserveSequence();
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = recovery ? RECOVERY_TABLES.map(table => ({ table,
            session: this.database.createSession({ table }) })) : [];
        try {
            const receipt = this.database.prepare(`SELECT request_checksum, response_json FROM multihog_mutation_receipts
                WHERE mutation_id = ?`).get(mutationId);
            if (receipt) {
                if (receipt.request_checksum !== requestChecksum) throw new MultihogMutationReuseError();
                const response = { ...parse(receipt.response_json, {}), idempotent: true };
                const ledger = this.database.prepare('SELECT sequence, result_checksum FROM user_commit_ledger WHERE mutation_id = ?')
                    .get(mutationId);
                if (recovery && ledger && !recovery.hasCommit(ledger.sequence, mutationId)) {
                    recovery.commit(ledger.sequence, mutationId, ledger.result_checksum);
                }
                this.database.exec('COMMIT');
                return response;
            }
            const current = this.database.prepare(`SELECT revision, payload FROM multihog_components
                WHERE scope_type = ? AND scope_id = ? AND component_name = ?`).get(scope, scopeId, component);
            const actualRevision = Number(current?.revision || 0);
            if (actualRevision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, actualRevision);
            const value = applyOperations(parse(current?.payload, {}), operations);
            const payload = serialize(value);
            const bytes = Buffer.byteLength(payload);
            if (bytes > MAX_COMPONENT_BYTES) {
                throw new MultihogStateError('Multihog component exceeds the 16 MB limit.', 'COMPONENT_TOO_LARGE', 413, { bytes });
            }
            const payloadChecksum = checksum(payload);
            const revision = actualRevision + 1;
            this.database.prepare(`INSERT INTO multihog_components(
                scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET
                revision = excluded.revision, payload = excluded.payload, checksum = excluded.checksum,
                mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`)
                .run(scope, scopeId, component, revision, payload, payloadChecksum, mutationId, now);
            const eventType = scope === GLOBAL_SCOPE ? 'global:changed' : 'campaign:changed';
            const revisions = { [component]: revision };
            this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, component_revisions_json, mutation_id, payload_json, committed_at
            ) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(eventType, scope === CAMPAIGN_SCOPE ? scopeId : null, serialize(revisions), mutationId,
                    serialize({ component, operations: operations.map(operation => operation.type) }), now);
            const response = { scope, scopeId, component, revision, checksum: payloadChecksum, value, committedAt: now, idempotent: false };
            const responseJson = serialize(response);
            this.database.prepare(`INSERT INTO multihog_mutation_receipts(
                mutation_id, scope_type, scope_id, component_name, request_checksum,
                expected_revision, response_json, committed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(mutationId, scope, scopeId, component, requestChecksum, expectedRevision, responseJson, now);
            this.#pruneWithinTransaction(now);
            if (recovery) {
                const resultChecksum = checksum(responseJson);
                this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                    result_checksum, committed_at) VALUES (?, ?, 'multihog-state', ?, ?, ?)`)
                    .run(sequence, mutationId, requestChecksum, resultChecksum, now);
                const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                    .filter(item => item.data.length > 0);
                recovery.prepare(sequence, mutationId, requestChecksum, changesets);
            }
            this.database.exec('COMMIT');
            if (recovery) recovery.commit(sequence, mutationId, checksum(responseJson));
            return response;
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        } finally {
            for (const item of sessions) {
                try { item.session.close(); } catch { /* already closed */ }
            }
        }
    }

    #pruneWithinTransaction(now) {
        this.database.prepare('DELETE FROM multihog_mutation_receipts WHERE committed_at < ?')
            .run(now - RECEIPT_MAX_AGE_MS);
        this.database.prepare(`DELETE FROM multihog_mutation_receipts WHERE mutation_id NOT IN (
            SELECT mutation_id FROM multihog_mutation_receipts ORDER BY committed_at DESC LIMIT ?
        )`).run(RECEIPT_LIMIT);
        this.database.prepare(`DELETE FROM multihog_lifecycle_events WHERE sequence NOT IN (
            SELECT sequence FROM multihog_lifecycle_events ORDER BY sequence DESC LIMIT ?
        )`).run(EVENT_LIMIT);
    }

    listEvents({ chatId = null, after = 0, limit = 100 } = {}) {
        const bounded = Math.max(1, Math.min(Number(limit) || 100, 500));
        const rows = chatId
            ? this.database.prepare(`SELECT * FROM multihog_lifecycle_events
                WHERE sequence > ? AND chat_id = ? ORDER BY sequence LIMIT ?`).all(after, chatId, bounded)
            : this.database.prepare(`SELECT * FROM multihog_lifecycle_events
                WHERE sequence > ? ORDER BY sequence LIMIT ?`).all(after, bounded);
        return rows.map(row => ({
            sequence: Number(row.sequence), type: row.event_type, chatId: row.chat_id,
            messageId: row.message_id, variantId: row.variant_id, generationId: row.generation_id,
            chatRevision: row.chat_revision == null ? null : Number(row.chat_revision),
            componentRevisions: parse(row.component_revisions_json, {}), mutationId: row.mutation_id,
            payload: parse(row.payload_json, {}), committedAt: Number(row.committed_at),
        }));
    }

    getStatus() {
        const walPath = `${this.databasePath}-wal`;
        return {
            healthy: true,
            writable: true,
            databasePath: this.databasePath,
            schemaVersion: 1,
            componentRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_components').get().count),
            componentBytes: Number(this.database.prepare('SELECT coalesce(sum(length(payload)), 0) AS bytes FROM multihog_components').get().bytes),
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_mutation_receipts').get().count),
            eventRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_lifecycle_events').get().count),
            walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
        };
    }
}

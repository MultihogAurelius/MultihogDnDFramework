import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { MutationReuseError, RevisionConflictError } from './errors.js';
import { userStateDatabasePath } from '../user-state/paths.js';
import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';

const WRITE_RECEIPT_RETENTION = 500;
const WRITE_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MEMO_HISTORY_RETENTION = 10;
const MEMO_HISTORY_RETENTION_BYTES = 16 * 1024 * 1024;
const APP_RECOVERY_TABLES = Object.freeze([
    'documents', 'campaign_history', 'campaign_redo', 'history_blobs', 'write_receipts', 'user_commit_ledger',
]);
const LORE_SCOPE_STATE_KEYS = Object.freeze([
    'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys',
    'campaignBooks', 'routerLog',
]);
const RETIRED_GLOBAL_KEYS = Object.freeze([
    'chatStates', 'chatStateProjectionOwner', '_persistence', 'profiles', 'activeProfile',
    'routerHistory', 'lastSeenPromptDefaultsSnapshot', 'mainSyspromptBackupEnabled',
    'stashedMainSysprompt', 'syspromptStashArmed', 'mainSyspromptBackupTs',
    'memoPersistedAt', 'memoPersistedBy',
]);

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function directoryBytes(directory) {
    if (!fs.existsSync(directory)) return 0;
    return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, item) => {
        const target = path.join(directory, item.name);
        if (item.isDirectory()) return total + directoryBytes(target);
        return total + (item.isFile() ? fs.statSync(target).size : 0);
    }, 0);
}

function documentValueForStorage(type, value) {
    if (type === 'multihog-global' && value && typeof value === 'object' && !Array.isArray(value)) {
        const sanitized = clone(value);
        for (const key of RETIRED_GLOBAL_KEYS) delete sanitized[key];
        for (const key of LORE_SCOPE_STATE_KEYS) delete sanitized[key];
        const cartridges = Array.isArray(sanitized.gameCartridges) ? sanitized.gameCartridges : [];
        if (cartridges.length > 32) throw new RangeError('At most 32 Game Cartridges may be stored.');
        let totalBytes = 0;
        for (const cartridge of cartridges) {
            const bytes = Buffer.byteLength(JSON.stringify(cartridge));
            if (bytes > 2 * 1024 * 1024) throw new RangeError('A Game Cartridge exceeds the 2 MB limit.');
            totalBytes += bytes;
        }
        if (totalBytes > 16 * 1024 * 1024) throw new RangeError('Game Cartridges exceed the 16 MB total limit.');
        return sanitized;
    }
    if (type === 'multihog-campaign' && value && typeof value === 'object' && !Array.isArray(value)) {
        const sanitized = clone(value);
        for (const key of LORE_SCOPE_STATE_KEYS) delete sanitized[key];
        delete sanitized.memoPersistedAt;
        delete sanitized.memoPersistedBy;
        const transcript = sanitized.adventureCompanion?.history;
        if (Array.isArray(transcript)) {
            sanitized.adventureCompanion.history = transcript.slice(-100);
            while (sanitized.adventureCompanion.history.length
                && Buffer.byteLength(JSON.stringify(sanitized.adventureCompanion.history)) > 512 * 1024) {
                sanitized.adventureCompanion.history.shift();
            }
        }
        if (sanitized.npcRelationshipLog && typeof sanitized.npcRelationshipLog === 'object') {
            for (const key of Object.keys(sanitized.npcRelationshipLog)) {
                const entries = sanitized.npcRelationshipLog[key];
                if (Array.isArray(entries)) sanitized.npcRelationshipLog[key] = entries.slice(0, 50);
            }
            while (Buffer.byteLength(JSON.stringify(sanitized.npcRelationshipLog)) > 1024 * 1024) {
                const key = Object.keys(sanitized.npcRelationshipLog)
                    .sort((a, b) => sanitized.npcRelationshipLog[b].length - sanitized.npcRelationshipLog[a].length)[0];
                if (!key) break;
                sanitized.npcRelationshipLog[key].pop();
                if (!sanitized.npcRelationshipLog[key].length) delete sanitized.npcRelationshipLog[key];
            }
        }
        for (const key of ['mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite']) {
            if (!Object.hasOwn(sanitized, key)) continue;
            const record = sanitized[key];
            if (!record || typeof record !== 'object' || Array.isArray(record)) {
                sanitized[key] = {};
                continue;
            }
            for (const site of Object.keys(record)) {
                if (!Array.isArray(record[site])) delete record[site];
                else record[site] = record[site].slice(-100);
            }
            while (Buffer.byteLength(JSON.stringify(record)) > 1024 * 1024) {
                const candidate = Object.keys(record)
                    .filter(site => record[site].length)
                    .sort((a, b) => record[b].length - record[a].length)[0];
                if (!candidate) break;
                record[candidate].shift();
                if (!record[candidate].length) delete record[candidate];
            }
        }
        return sanitized;
    }
    if (type !== 'native-settings' || !value || typeof value !== 'object' || Array.isArray(value)) return value;
    const extensionSettings = value.extension_settings;
    if (!extensionSettings || typeof extensionSettings !== 'object' || Array.isArray(extensionSettings)
        || !Object.hasOwn(extensionSettings, 'rpg_tracker')) return value;
    const sanitizedExtensions = { ...extensionSettings };
    delete sanitizedExtensions.rpg_tracker;
    return { ...value, extension_settings: sanitizedExtensions };
}

function splitCampaignHistory(type, value) {
    if (type !== 'multihog-campaign' || !value || typeof value !== 'object' || Array.isArray(value)) {
        return { value, history: null };
    }
    const stored = clone(value);
    const memos = Array.isArray(stored.memoHistory) ? stored.memoHistory.slice(0, MEMO_HISTORY_RETENTION) : [];
    const maps = Array.isArray(stored.dungeonMapHistory) ? stored.dungeonMapHistory.slice(0, MEMO_HISTORY_RETENTION) : [];
    delete stored.memoHistory;
    delete stored.dungeonMapHistory;
    delete stored.memoPersistedAt;
    delete stored.memoPersistedBy;
    return {
        value: stored,
        history: memos.map((memo, position) => ({ memo, map: maps[position] ?? null, position })),
    };
}

export function serializeDocument(value) {
    return JSON.stringify(value ?? null);
}

export function checksumDocument(serialized) {
    return crypto.createHash('sha256').update(serialized).digest('hex');
}

function parseDocument(row) {
    if (!row) return null;
    return {
        type: row.document_type,
        key: row.document_key,
        revision: Number(row.revision),
        value: JSON.parse(row.payload),
        checksum: row.checksum,
        mutationId: row.mutation_id,
        updatedAt: Number(row.updated_at),
    };
}

export class AppStateRepository {
    constructor(userRoot, options = {}) {
        this.userRoot = userRoot;
        this.testHooks = options.testHooks || {};
        this.memoHistoryRetentionBytes = options.memoHistoryRetentionBytes ?? MEMO_HISTORY_RETENTION_BYTES;
        this.databasePath = options.databasePath || userStateDatabasePath(userRoot);
        fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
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
        this.database.exec('PRAGMA busy_timeout = 5000');
        this.database.exec('PRAGMA wal_autocheckpoint = 256');
        this.database.exec('PRAGMA journal_size_limit = 33554432');
        this.#createPreMigrationBackupIfNeeded();
        this.#migrateSchema();
        this.assertHealthy();
    }

    #migrateSchema() {
        this.database.exec(`
            CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS documents (
                document_type TEXT NOT NULL, document_key TEXT NOT NULL,
                revision INTEGER NOT NULL CHECK (revision > 0),
                payload TEXT NOT NULL CHECK (json_valid(payload)), checksum TEXT NOT NULL,
                mutation_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY (document_type, document_key)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS write_receipts (
                document_type TEXT NOT NULL, document_key TEXT NOT NULL, mutation_id TEXT NOT NULL,
                request_checksum TEXT NOT NULL, expected_revision INTEGER NOT NULL,
                result_revision INTEGER NOT NULL, result_checksum TEXT NOT NULL, committed_at INTEGER NOT NULL,
                PRIMARY KEY (document_type, document_key, mutation_id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS history_blobs (
                checksum TEXT PRIMARY KEY,
                compressed_payload BLOB NOT NULL,
                raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
                created_at INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS campaign_history (
                campaign_key TEXT NOT NULL,
                position INTEGER NOT NULL CHECK (position >= 0 AND position < 10),
                memo_checksum TEXT NOT NULL REFERENCES history_blobs(checksum),
                map_checksum TEXT REFERENCES history_blobs(checksum),
                created_at INTEGER NOT NULL,
                PRIMARY KEY (campaign_key, position)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS campaign_redo (
                campaign_key TEXT NOT NULL,
                position INTEGER NOT NULL CHECK (position >= 0 AND position < 10),
                memo_checksum TEXT NOT NULL REFERENCES history_blobs(checksum),
                map_checksum TEXT REFERENCES history_blobs(checksum),
                created_at INTEGER NOT NULL,
                PRIMARY KEY (campaign_key, position)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS campaign_history_created ON campaign_history(created_at, position DESC);
            CREATE TABLE IF NOT EXISTS user_commit_ledger (
                sequence INTEGER PRIMARY KEY,
                mutation_id TEXT NOT NULL UNIQUE,
                domain TEXT NOT NULL,
                request_checksum TEXT NOT NULL,
                result_checksum TEXT NOT NULL,
                committed_at INTEGER NOT NULL
            ) STRICT;
            DROP TABLE IF EXISTS checkpoints;
            DROP INDEX IF EXISTS checkpoints_document_created;
            INSERT INTO app_metadata(key, value) VALUES ('schema-version', '2')
                ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        `);
    }

    #createPreMigrationBackupIfNeeded() {
        const metadataExists = this.database.prepare(`SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'app_metadata'`).get();
        if (!metadataExists) return;
        const version = Number(this.database.prepare(`SELECT value FROM app_metadata WHERE key = 'schema-version'`).get()?.value || 0);
        if (version >= 2) return;
        const directory = path.join(this.userRoot, 'backups', 'app-state');
        fs.mkdirSync(directory, { recursive: true });
        const destination = path.join(directory, 'app-state-pre-stage-1b.sqlite3');
        if (fs.existsSync(destination)) return;
        this.database.exec('PRAGMA wal_checkpoint(FULL)');
        this.database.prepare('VACUUM INTO ?').run(destination);
        const verification = new DatabaseSync(destination, { readOnly: true });
        try {
            const failures = verification.prepare('PRAGMA quick_check').all().filter(row => Object.values(row)[0] !== 'ok');
            if (failures.length) throw new Error('Pre-migration app-state backup failed verification.');
        } finally {
            verification.close();
        }
    }

    assertHealthy() {
        const result = this.database.prepare('PRAGMA quick_check').all();
        const failures = result.filter(row => Object.values(row)[0] !== 'ok');
        if (failures.length) throw new Error(`SQLite quick_check failed: ${JSON.stringify(failures)}`);
    }

    close() {
        this.database.close();
    }

    getMetadata(key) {
        return this.database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key)?.value ?? null;
    }

    setMetadata(key, value) {
        this.database.prepare(`INSERT INTO app_metadata(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
    }

    getDocument(type, key) {
        const document = parseDocument(this.database.prepare(`SELECT document_type, document_key, revision, payload, checksum,
            mutation_id, updated_at FROM documents WHERE document_type = ? AND document_key = ?`).get(type, key));
        return this.#hydrateCampaignHistory(document);
    }

    listDocuments(type) {
        return this.database.prepare(`SELECT document_type, document_key, revision, payload, checksum, mutation_id,
            updated_at FROM documents WHERE document_type = ? ORDER BY document_key`).all(type)
            .map(parseDocument).map(document => this.#hydrateCampaignHistory(document));
    }

    #hydrateCampaignHistory(document) {
        if (!document || document.type !== 'multihog-campaign') return document;
        const rows = this.database.prepare(`SELECT position, memo_checksum AS memoChecksum, map_checksum AS mapChecksum
            FROM campaign_history WHERE campaign_key = ? ORDER BY position`).all(document.key);
        document.value.memoHistory = rows.map(row => this.#readHistoryBlob(row.memoChecksum));
        document.value.dungeonMapHistory = rows.map(row => row.mapChecksum ? this.#readHistoryBlob(row.mapChecksum) : null);
        return document;
    }

    #readHistoryBlob(blobChecksum) {
        const row = this.database.prepare('SELECT compressed_payload FROM history_blobs WHERE checksum = ?').get(blobChecksum);
        if (!row) return null;
        return JSON.parse(zlib.gunzipSync(row.compressed_payload).toString('utf8'));
    }

    importDocuments(documents, manifest) {
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const count = Number(this.database.prepare('SELECT COUNT(*) AS count FROM documents').get().count);
            if (count !== 0 || this.getMetadata('migration-manifest')) throw new Error('The database has already been initialized.');
            const insertDocument = this.database.prepare(`INSERT INTO documents(
                document_type, document_key, revision, payload, checksum, mutation_id, updated_at
            ) VALUES (?, ?, 1, ?, ?, ?, ?)`);
            for (const document of documents) {
                const split = splitCampaignHistory(document.type, document.value);
                const payload = serializeDocument(split.value);
                const checksum = checksumDocument(payload);
                const mutationId = `legacy-import:${manifest.sourceChecksum}:${document.type}:${document.key}`;
                insertDocument.run(document.type, document.key, payload, checksum, mutationId, now);
                if (split.history) this.#replaceCampaignHistoryWithinTransaction(document.key, split.history, now);
            }
            this.setMetadata('migration-manifest', JSON.stringify({ ...manifest, importedAt: now }));
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    commitDocument({ type, key, value, expectedRevision, mutationId }) {
        if (!type || !key || !mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
            throw new TypeError('A type, key, mutationId, and non-negative expectedRevision are required.');
        }
        const sanitized = documentValueForStorage(type, value);
        const requestChecksum = checksumDocument(serializeDocument(sanitized));
        const split = splitCampaignHistory(type, sanitized);
        const payload = serializeDocument(split.value);
        const payloadChecksum = checksumDocument(payload);
        const now = Date.now();
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        recovery?.reconcileCommittedLedger(this.database);
        const sequence = recovery?.reserveSequence();
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = recovery ? APP_RECOVERY_TABLES.map(table => ({ table,
            session: this.database.createSession({ table }) })) : [];
        try {
            const receipt = this.database.prepare(`SELECT request_checksum, expected_revision, result_revision,
                result_checksum, committed_at FROM write_receipts
                WHERE document_type = ? AND document_key = ? AND mutation_id = ?`).get(type, key, mutationId);
            if (receipt) {
                if (receipt.request_checksum !== requestChecksum || Number(receipt.expected_revision) !== expectedRevision) {
                    throw new MutationReuseError();
                }
                if (recovery) {
                    const ledger = this.database.prepare(`SELECT sequence, result_checksum FROM user_commit_ledger
                        WHERE mutation_id = ?`).get(mutationId);
                    if (ledger && !recovery.hasCommit(ledger.sequence, mutationId)) {
                        recovery.commit(ledger.sequence, mutationId, ledger.result_checksum);
                    }
                }
                this.database.exec('COMMIT');
                for (const item of sessions) item.session.close();
                return { revision: Number(receipt.result_revision), checksum: receipt.result_checksum,
                    committedAt: Number(receipt.committed_at), idempotent: true };
            }
            const current = this.database.prepare('SELECT revision FROM documents WHERE document_type = ? AND document_key = ?').get(type, key);
            const actualRevision = Number(current?.revision ?? 0);
            if (actualRevision !== expectedRevision) throw new RevisionConflictError(expectedRevision, actualRevision);
            const revision = actualRevision + 1;
            this.database.prepare(`INSERT INTO documents(document_type, document_key, revision, payload, checksum, mutation_id, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(document_type, document_key) DO UPDATE SET revision = excluded.revision,
                    payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id,
                updated_at = excluded.updated_at`).run(type, key, revision, payload, payloadChecksum, mutationId, now);
            if (split.history) this.#replaceCampaignHistoryWithinTransaction(key, split.history, now);
            this.testHooks.afterDocumentWrite?.();
            this.database.prepare(`INSERT INTO write_receipts(document_type, document_key, mutation_id, request_checksum,
                expected_revision, result_revision, result_checksum, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(type, key, mutationId, requestChecksum, expectedRevision, revision, payloadChecksum, now);
            this.#pruneReceiptsWithinTransaction(now);
            const response = { revision, checksum: payloadChecksum, committedAt: now, idempotent: false };
            if (recovery) {
                const resultChecksum = checksumDocument(serializeDocument(response));
                this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                    result_checksum, committed_at) VALUES (?, ?, 'app-state', ?, ?, ?)`)
                    .run(sequence, mutationId, requestChecksum, resultChecksum, now);
                const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                    .filter(item => item.data.length > 0);
                recovery.prepare(sequence, mutationId, requestChecksum, changesets);
            }
            this.database.exec('COMMIT');
            if (recovery) recovery.commit(sequence, mutationId, checksumDocument(serializeDocument(response)));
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

    #replaceCampaignHistoryWithinTransaction(key, history, now) {
        this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(key);
        this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(key);
        const insertBlob = this.database.prepare(`INSERT INTO history_blobs(checksum, compressed_payload, raw_bytes, created_at)
            VALUES (?, ?, ?, ?) ON CONFLICT(checksum) DO NOTHING`);
        const insertHistory = this.database.prepare(`INSERT INTO campaign_history(
            campaign_key, position, memo_checksum, map_checksum, created_at) VALUES (?, ?, ?, ?, ?)`);
        for (const item of history.slice(0, MEMO_HISTORY_RETENTION)) {
            const memoSerialized = serializeDocument(item.memo);
            const memoChecksum = checksumDocument(memoSerialized);
            insertBlob.run(memoChecksum, zlib.gzipSync(memoSerialized), Buffer.byteLength(memoSerialized), now);
            let mapChecksum = null;
            if (item.map !== null && item.map !== undefined) {
                const mapSerialized = serializeDocument(item.map);
                mapChecksum = checksumDocument(mapSerialized);
                insertBlob.run(mapChecksum, zlib.gzipSync(mapSerialized), Buffer.byteLength(mapSerialized), now);
            }
            insertHistory.run(key, item.position, memoChecksum, mapChecksum, now);
        }
        this.#removeUnreferencedHistoryBlobs();
        this.#pruneHistoryWithinTransaction();
    }

    #pruneHistoryWithinTransaction() {
        let bytes = Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes FROM history_blobs').get().bytes);
        if (bytes <= this.memoHistoryRetentionBytes) return;
        const rows = this.database.prepare(`SELECT 'campaign_history' AS tableName, campaign_key AS campaignKey, position, created_at AS createdAt
            FROM campaign_history UNION ALL SELECT 'campaign_redo', campaign_key, position, created_at FROM campaign_redo
            ORDER BY createdAt ASC, position DESC`).all();
        for (const row of rows) {
            if (bytes <= this.memoHistoryRetentionBytes) break;
            this.database.prepare(`DELETE FROM ${row.tableName} WHERE campaign_key = ? AND position = ?`)
                .run(row.campaignKey, row.position);
            this.#removeUnreferencedHistoryBlobs();
            bytes = Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes FROM history_blobs').get().bytes);
        }
    }

    #removeUnreferencedHistoryBlobs() {
        this.database.exec(`DELETE FROM history_blobs WHERE checksum NOT IN (
            SELECT memo_checksum FROM campaign_history
            UNION SELECT map_checksum FROM campaign_history WHERE map_checksum IS NOT NULL
            UNION SELECT memo_checksum FROM campaign_redo
            UNION SELECT map_checksum FROM campaign_redo WHERE map_checksum IS NOT NULL
        )`);
    }

    #pruneReceiptsWithinTransaction(now) {
        this.database.prepare('DELETE FROM write_receipts WHERE committed_at < ?').run(now - WRITE_RECEIPT_MAX_AGE_MS);
        this.database.prepare(`DELETE FROM write_receipts WHERE rowid NOT IN (
            SELECT rowid FROM write_receipts ORDER BY committed_at DESC, rowid DESC LIMIT ?
        )`).run(WRITE_RECEIPT_RETENTION);
    }

    cloneCampaign(sourceKey, targetKey, mutationId = crypto.randomUUID(), expectedRevision) {
        if (!sourceKey || !targetKey || sourceKey === targetKey) throw new TypeError('Distinct source and target campaign keys are required.');
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const source = this.database.prepare('SELECT * FROM documents WHERE document_type = ? AND document_key = ?')
                .get('multihog-campaign', sourceKey);
            if (!source) throw new TypeError('Source campaign does not exist.');
            if (!Number.isInteger(expectedRevision) || Number(source.revision) !== expectedRevision) {
                throw new RevisionConflictError(expectedRevision, Number(source.revision));
            }
            if (this.database.prepare('SELECT 1 FROM documents WHERE document_type = ? AND document_key = ?')
                .get('multihog-campaign', targetKey)) throw new TypeError('Target campaign already exists.');
            this.database.prepare(`INSERT INTO documents(document_type, document_key, revision, payload, checksum, mutation_id, updated_at)
                VALUES ('multihog-campaign', ?, 1, ?, ?, ?, ?)`).run(targetKey, source.payload, source.checksum, mutationId, now);
            this.database.prepare(`INSERT INTO campaign_history(campaign_key, position, memo_checksum, map_checksum, created_at)
                SELECT ?, position, memo_checksum, map_checksum, ? FROM campaign_history WHERE campaign_key = ?`)
                .run(targetKey, now, sourceKey);
            this.database.prepare(`INSERT INTO campaign_redo(campaign_key, position, memo_checksum, map_checksum, created_at)
                SELECT ?, position, memo_checksum, map_checksum, ? FROM campaign_redo WHERE campaign_key = ?`)
                .run(targetKey, now, sourceKey);
            this.database.exec('COMMIT');
            return this.getDocument('multihog-campaign', targetKey);
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    rekeyCampaign(sourceKey, targetKey, expectedRevision) {
        if (!sourceKey || !targetKey || sourceKey === targetKey) throw new TypeError('Distinct source and target campaign keys are required.');
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const source = this.database.prepare(`SELECT revision FROM documents
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(sourceKey);
            if (!source) throw new TypeError('Source campaign does not exist.');
            if (!Number.isInteger(expectedRevision) || Number(source.revision) !== expectedRevision) {
                throw new RevisionConflictError(expectedRevision, Number(source.revision));
            }
            if (this.database.prepare('SELECT 1 FROM documents WHERE document_type = ? AND document_key = ?')
                .get('multihog-campaign', targetKey)) throw new TypeError('Target campaign already exists.');
            const result = this.database.prepare(`UPDATE documents SET document_key = ?, updated_at = ?
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(targetKey, Date.now(), sourceKey);
            if (!Number(result.changes)) throw new TypeError('Source campaign does not exist.');
            this.database.prepare('UPDATE campaign_history SET campaign_key = ? WHERE campaign_key = ?').run(targetKey, sourceKey);
            this.database.prepare('UPDATE campaign_redo SET campaign_key = ? WHERE campaign_key = ?').run(targetKey, sourceKey);
            this.database.prepare(`UPDATE write_receipts SET document_key = ?
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(targetKey, sourceKey);
            this.database.exec('COMMIT');
            return this.getDocument('multihog-campaign', targetKey);
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    deleteCampaign(key, expectedRevision) {
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const row = this.database.prepare(`SELECT revision FROM documents
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(key);
            if (!row) {
                this.database.exec('COMMIT');
                return { deleted: false };
            }
            if (Number.isInteger(expectedRevision) && Number(row.revision) !== expectedRevision) {
                throw new RevisionConflictError(expectedRevision, Number(row.revision));
            }
            this.database.prepare(`DELETE FROM documents WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(key);
            this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(key);
            this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(key);
            this.database.prepare(`DELETE FROM write_receipts WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(key);
            this.#removeUnreferencedHistoryBlobs();
            this.database.exec('COMMIT');
            return { deleted: true };
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    clearCampaignHistory(key) {
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const result = this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(key);
            this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(key);
            this.#removeUnreferencedHistoryBlobs();
            this.database.exec('COMMIT');
            return { cleared: Number(result.changes) };
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    #historyRows(table, key) {
        if (!['campaign_history', 'campaign_redo'].includes(table)) throw new TypeError('Invalid history table.');
        return this.database.prepare(`SELECT memo_checksum AS memoChecksum, map_checksum AS mapChecksum, created_at AS createdAt
            FROM ${table} WHERE campaign_key = ? ORDER BY position`).all(key);
    }

    #writeHistoryRowsWithinTransaction(table, key, rows) {
        if (!['campaign_history', 'campaign_redo'].includes(table)) throw new TypeError('Invalid history table.');
        this.database.prepare(`DELETE FROM ${table} WHERE campaign_key = ?`).run(key);
        const insert = this.database.prepare(`INSERT INTO ${table}(
            campaign_key, position, memo_checksum, map_checksum, created_at) VALUES (?, ?, ?, ?, ?)`);
        for (const [position, row] of rows.slice(0, MEMO_HISTORY_RETENTION).entries()) {
            insert.run(key, position, row.memoChecksum, row.mapChecksum || null, row.createdAt || Date.now());
        }
    }

    #storeHistoryValueWithinTransaction(value, now) {
        const serialized = serializeDocument(value);
        const blobChecksum = checksumDocument(serialized);
        this.database.prepare(`INSERT INTO history_blobs(checksum, compressed_payload, raw_bytes, created_at)
            VALUES (?, ?, ?, ?) ON CONFLICT(checksum) DO NOTHING`)
            .run(blobChecksum, zlib.gzipSync(serialized), Buffer.byteLength(serialized), now);
        return blobChecksum;
    }

    mutateCampaignHistory(key, direction, { expectedRevision, currentMapSnapshot = null } = {}) {
        const redo = direction === 'redo';
        if (!['undo', 'redo'].includes(direction)) throw new TypeError('History direction must be undo or redo.');
        const sourceTable = redo ? 'campaign_redo' : 'campaign_history';
        const destinationTable = redo ? 'campaign_history' : 'campaign_redo';
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const document = this.database.prepare(`SELECT revision, payload FROM documents
                WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(key);
            if (!document) throw new TypeError('Campaign does not exist.');
            const actualRevision = Number(document.revision);
            if (Number.isInteger(expectedRevision) && expectedRevision !== actualRevision) {
                throw new RevisionConflictError(expectedRevision, actualRevision);
            }
            const source = this.#historyRows(sourceTable, key);
            if (!source.length) {
                this.database.exec('COMMIT');
                return { changed: false, revision: actualRevision, mapSnapshot: null };
            }
            const target = source.shift();
            const targetMemo = this.#readHistoryBlob(target.memoChecksum) ?? '';
            const targetMap = target.mapChecksum ? this.#readHistoryBlob(target.mapChecksum) : null;
            const destination = this.#historyRows(destinationTable, key);
            const value = JSON.parse(document.payload);
            destination.unshift({
                memoChecksum: this.#storeHistoryValueWithinTransaction(value.currentMemo ?? '', now),
                mapChecksum: currentMapSnapshot == null ? null : this.#storeHistoryValueWithinTransaction(currentMapSnapshot, now),
                createdAt: now,
            });
            value.currentMemo = targetMemo;
            value.historyIndex = -1;
            const payload = serializeDocument(value);
            const revision = actualRevision + 1;
            this.database.prepare(`UPDATE documents SET revision = ?, payload = ?, checksum = ?, mutation_id = ?, updated_at = ?
                WHERE document_type = 'multihog-campaign' AND document_key = ?`)
                .run(revision, payload, checksumDocument(payload), `history-${direction}:${crypto.randomUUID()}`, now, key);
            this.#writeHistoryRowsWithinTransaction(sourceTable, key, source);
            this.#writeHistoryRowsWithinTransaction(destinationTable, key, destination);
            this.#removeUnreferencedHistoryBlobs();
            this.#pruneHistoryWithinTransaction();
            this.database.exec('COMMIT');
            return {
                changed: true, direction, revision, value: this.getDocument('multihog-campaign', key).value,
                mapSnapshot: targetMap,
            };
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    listCampaignHistory(key) {
        const undo = this.database.prepare(`SELECT h.position, h.created_at AS createdAt,
            length(m.compressed_payload) + coalesce(length(mp.compressed_payload), 0) AS compressedBytes
            FROM campaign_history h JOIN history_blobs m ON m.checksum = h.memo_checksum
            LEFT JOIN history_blobs mp ON mp.checksum = h.map_checksum
            WHERE h.campaign_key = ? ORDER BY h.position`).all(key).map(row => ({
            position: Number(row.position), createdAt: Number(row.createdAt), compressedBytes: Number(row.compressedBytes),
        }));
        const redo = this.#historyRows('campaign_redo', key).map((row, position) => ({
            position, createdAt: Number(row.createdAt), redo: true,
        }));
        return { undo, redo };
    }

    getStorageMetrics() {
        const stat = fs.statSync(this.databasePath);
        const walPath = `${this.databasePath}-wal`;
        const byType = this.database.prepare(`SELECT document_type AS type, count(*) AS count,
            coalesce(sum(length(payload)), 0) AS payloadBytes FROM documents GROUP BY document_type`).all();
        return {
            databaseBytes: stat.size,
            walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
            documents: byType.map(row => ({ ...row, count: Number(row.count), payloadBytes: Number(row.payloadBytes) })),
            historyRows: Number(this.database.prepare('SELECT count(*) AS count FROM campaign_history').get().count),
            historyBytes: Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes FROM history_blobs').get().bytes),
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM write_receipts').get().count),
            backupBytes: directoryBytes(path.join(this.userRoot, 'backups', 'user-state')),
        };
    }

    compact() {
        this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        this.database.exec('PRAGMA incremental_vacuum');
    }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { MutationReuseError, RevisionConflictError, WriterLeaseError } from './errors.js';

const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
const CHECKPOINT_RETENTION = 25;
const LEASE_DURATION_MS = 30 * 1000;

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
        this.databasePath = options.databasePath || path.join(userRoot, 'app-state.sqlite3');
        fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
        this.database = new DatabaseSync(this.databasePath, {
            allowExtension: false,
            enableForeignKeyConstraints: true,
            timeout: 5000,
        });
        this.database.enableDefensive(true);
        this.database.exec('PRAGMA journal_mode = WAL');
        this.database.exec('PRAGMA synchronous = FULL');
        this.database.exec('PRAGMA foreign_keys = ON');
        this.database.exec('PRAGMA busy_timeout = 5000');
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
            CREATE TABLE IF NOT EXISTS checkpoints (
                id INTEGER PRIMARY KEY AUTOINCREMENT, document_type TEXT NOT NULL, document_key TEXT NOT NULL,
                revision INTEGER NOT NULL, checksum TEXT NOT NULL, compressed_payload BLOB NOT NULL,
                reason TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
                created_at INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS checkpoints_document_created
                ON checkpoints(document_type, document_key, created_at DESC);
            CREATE TABLE IF NOT EXISTS writer_lease (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1), token TEXT NOT NULL, owner_id TEXT NOT NULL,
                acquired_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
            ) STRICT;
            INSERT INTO app_metadata(key, value) VALUES ('schema-version', '1') ON CONFLICT(key) DO NOTHING;
        `);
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
        return parseDocument(this.database.prepare(`SELECT document_type, document_key, revision, payload, checksum,
            mutation_id, updated_at FROM documents WHERE document_type = ? AND document_key = ?`).get(type, key));
    }

    listDocuments(type) {
        return this.database.prepare(`SELECT document_type, document_key, revision, payload, checksum, mutation_id,
            updated_at FROM documents WHERE document_type = ? ORDER BY document_key`).all(type).map(parseDocument);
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
            const insertCheckpoint = this.database.prepare(`INSERT INTO checkpoints(
                document_type, document_key, revision, checksum, compressed_payload, reason, pinned, created_at
            ) VALUES (?, ?, 1, ?, ?, 'legacy-import', 1, ?)`);
            for (const document of documents) {
                const payload = serializeDocument(document.value);
                const checksum = checksumDocument(payload);
                const mutationId = `legacy-import:${manifest.sourceChecksum}:${document.type}:${document.key}`;
                insertDocument.run(document.type, document.key, payload, checksum, mutationId, now);
                insertCheckpoint.run(document.type, document.key, checksum, zlib.gzipSync(payload), now);
            }
            this.setMetadata('migration-manifest', JSON.stringify({ ...manifest, importedAt: now }));
            this.database.exec('COMMIT');
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    commitDocument({ type, key, value, expectedRevision, mutationId, leaseToken, checkpointReason = 'interval', system = false }) {
        if (!type || !key || !mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
            throw new TypeError('A type, key, mutationId, and non-negative expectedRevision are required.');
        }
        const payload = serializeDocument(value);
        const requestChecksum = checksumDocument(payload);
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            if (!system) this.#assertLease(leaseToken, now);
            const receipt = this.database.prepare(`SELECT request_checksum, expected_revision, result_revision,
                result_checksum, committed_at FROM write_receipts
                WHERE document_type = ? AND document_key = ? AND mutation_id = ?`).get(type, key, mutationId);
            if (receipt) {
                if (receipt.request_checksum !== requestChecksum || Number(receipt.expected_revision) !== expectedRevision) {
                    throw new MutationReuseError();
                }
                this.database.exec('COMMIT');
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
                updated_at = excluded.updated_at`).run(type, key, revision, payload, requestChecksum, mutationId, now);
            this.testHooks.afterDocumentWrite?.();
            this.database.prepare(`INSERT INTO write_receipts(document_type, document_key, mutation_id, request_checksum,
                expected_revision, result_revision, result_checksum, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(type, key, mutationId, requestChecksum, expectedRevision, revision, requestChecksum, now);
            this.#checkpointWithinTransaction(type, key, revision, requestChecksum, payload, checkpointReason, false, now);
            this.database.exec('COMMIT');
            return { revision, checksum: requestChecksum, committedAt: now, idempotent: false };
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    createCheckpoint(type, key, reason = 'manual', pinned = false) {
        const document = this.getDocument(type, key);
        if (!document) return null;
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const id = this.#checkpointWithinTransaction(type, key, document.revision, document.checksum,
                serializeDocument(document.value), reason, pinned, now, true);
            this.database.exec('COMMIT');
            return id;
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    #checkpointWithinTransaction(type, key, revision, checksum, payload, reason, pinned, now, force = false) {
        const latest = this.database.prepare(`SELECT created_at FROM checkpoints WHERE document_type = ? AND document_key = ?
            ORDER BY created_at DESC LIMIT 1`).get(type, key);
        const intervalElapsed = !latest || now - Number(latest.created_at) >= CHECKPOINT_INTERVAL_MS;
        const eventReason = ['manual', 'chat-switch', 'migration', 'pre-schema-migration', 'legacy-import'].includes(reason);
        if (!force && !pinned && !eventReason && !intervalElapsed) return null;
        const info = this.database.prepare(`INSERT INTO checkpoints(document_type, document_key, revision, checksum,
            compressed_payload, reason, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(type, key, revision, checksum, zlib.gzipSync(payload), reason, pinned ? 1 : 0, now);
        this.database.prepare(`DELETE FROM checkpoints WHERE id IN (SELECT id FROM checkpoints
            WHERE document_type = ? AND document_key = ? AND pinned = 0
            ORDER BY created_at DESC LIMIT -1 OFFSET ?)`)
            .run(type, key, CHECKPOINT_RETENTION);
        return Number(info.lastInsertRowid);
    }

    listCheckpoints(type, key) {
        return this.database.prepare(`SELECT id, document_type AS type, document_key AS key, revision, checksum,
            reason, pinned, created_at AS createdAt, length(compressed_payload) AS compressedBytes
            FROM checkpoints WHERE document_type = ? AND document_key = ? ORDER BY created_at DESC`)
            .all(type, key).map(row => ({ ...row, id: Number(row.id), revision: Number(row.revision),
                createdAt: Number(row.createdAt), pinned: Boolean(row.pinned) }));
    }

    acquireLease(ownerId) {
        if (!ownerId) throw new TypeError('ownerId is required.');
        const now = Date.now();
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const lease = this.database.prepare('SELECT * FROM writer_lease WHERE singleton = 1').get();
            if (lease && Number(lease.expires_at) > now && lease.owner_id !== ownerId) {
                this.database.exec('COMMIT');
                return { writable: false, ownerId: lease.owner_id, expiresAt: Number(lease.expires_at) };
            }
            const token = crypto.randomUUID();
            const acquiredAt = lease?.owner_id === ownerId ? Number(lease.acquired_at) : now;
            const expiresAt = now + LEASE_DURATION_MS;
            this.database.prepare(`INSERT INTO writer_lease(singleton, token, owner_id, acquired_at, renewed_at, expires_at)
                VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET token = excluded.token,
                    owner_id = excluded.owner_id, acquired_at = excluded.acquired_at,
                    renewed_at = excluded.renewed_at, expires_at = excluded.expires_at`)
                .run(token, ownerId, acquiredAt, now, expiresAt);
            this.database.exec('COMMIT');
            return { writable: true, token, ownerId, acquiredAt, renewedAt: now, expiresAt };
        } catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }

    renewLease(token) {
        const now = Date.now();
        const expiresAt = now + LEASE_DURATION_MS;
        const result = this.database.prepare(`UPDATE writer_lease SET renewed_at = ?, expires_at = ?
            WHERE singleton = 1 AND token = ? AND expires_at > ?`).run(now, expiresAt, token, now);
        if (Number(result.changes) !== 1) throw new WriterLeaseError('The writer lease expired or belongs to another tab.');
        return { writable: true, renewedAt: now, expiresAt };
    }

    releaseLease(token) {
        return Number(this.database.prepare('DELETE FROM writer_lease WHERE singleton = 1 AND token = ?').run(token).changes) === 1;
    }

    assertWriterLease(token) {
        this.#assertLease(token, Date.now());
    }

    #assertLease(token, now) {
        if (!token) throw new WriterLeaseError();
        const lease = this.database.prepare('SELECT expires_at FROM writer_lease WHERE singleton = 1 AND token = ?').get(token);
        if (!lease || Number(lease.expires_at) <= now) {
            throw new WriterLeaseError('The writer lease expired or belongs to another tab.');
        }
    }
}

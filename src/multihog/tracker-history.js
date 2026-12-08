import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { memoHistoryValue } from './memo-actors.js';

import { deleteStoredMap, readStoredMap, writeStoredMap } from '../lorebooks/map-store.js';
import { MultihogStateError } from './errors.js';
import { pruneHistoryWithinTransaction } from '../user-state/history-retention.js';

export function historyChecksum(value) {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Read bounded undo payloads fail-closed; these are features, never recovery authorities. */
export function readHistoryBlob(compressed, rawBytes, expectedChecksum) {
    const maxBytes = 16 * 1024 * 1024;
    try {
        if (!compressed || !Number.isSafeInteger(Number(rawBytes)) || Number(rawBytes) < 0
            || Number(rawBytes) > maxBytes) throw new Error('Invalid history payload size.');
        const raw = zlib.gunzipSync(compressed, { maxOutputLength: maxBytes });
        if (raw.length !== Number(rawBytes)
            || crypto.createHash('sha256').update(raw).digest('hex') !== expectedChecksum) {
            throw new Error('History checksum mismatch.');
        }
        return JSON.parse(raw.toString('utf8'));
    } catch {
        throw new MultihogStateError('Tracker history failed integrity verification.', 'HISTORY_CORRUPT', 503);
    }
}

export function captureTrackerMaps(database, chatId) {
    const config = database.prepare(`SELECT payload FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = JSON.parse(config?.payload || '{}').lorebookScopeId || chatId;
    const maps = database.prepare(`SELECT e.id AS row_id, e.public_id, e.label, b.name
        FROM map_sites m JOIN entries e ON e.id = m.entry_id JOIN scope_books s ON s.lorebook_id = e.lorebook_id
        JOIN lorebooks b ON b.id = e.lorebook_id WHERE s.scope_id = ? ORDER BY e.id`).all(scopeId)
        .map(row => {
            const stored = readStoredMap(database, row.row_id);
            return stored ? { uid: row.public_id, publicId: row.public_id, comment: row.label,
                bookName: row.name, document: stored.document, operationIds: stored.operationIds } : null;
        }).filter(Boolean);
    return { version: 2, scopeId, bookName: '', maps };
}

export function historyRows(database, chatId, redo = false) {
    const table = redo ? 'campaign_redo' : 'campaign_history';
    return database.prepare(`SELECT memo_checksum, map_checksum, created_at FROM ${table}
        WHERE campaign_key = ? ORDER BY position`).all(chatId);
}

export function replaceHistoryRows(database, chatId, rows, redo = false) {
    const table = redo ? 'campaign_redo' : 'campaign_history';
    database.prepare(`DELETE FROM ${table} WHERE campaign_key = ?`).run(chatId);
    const insert = database.prepare(`INSERT INTO ${table}(campaign_key, position, memo_checksum, map_checksum, created_at)
        VALUES (?, ?, ?, ?, ?)`);
    rows.slice(0, 10).forEach((row, position) => insert.run(chatId, position, row.memo_checksum, row.map_checksum, row.created_at));
}

export function storeHistoryPair(database, memo, maps, now) {
    const insert = database.prepare(`INSERT INTO history_blobs(checksum, compressed_payload, raw_bytes, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(checksum) DO NOTHING`);
    const store = value => {
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text) > 16 * 1024 * 1024) {
            throw new MultihogStateError('Tracker undo snapshot exceeds 16 MB.', 'HISTORY_TOO_LARGE', 413);
        }
        const hash = historyChecksum(value);
        insert.run(hash, zlib.gzipSync(text), Buffer.byteLength(text), now);
        return hash;
    };
    return { memo_checksum: store(memo), map_checksum: store(maps), created_at: now };
}

/** Selective map restore: immutable IDs, current scope, preserve all non-map fields. */
export function restoreTrackerMaps(database, chatId, snapshot, now) {
    const live = captureTrackerMaps(database, chatId);
    if (![1, 2].includes(snapshot?.version) || snapshot.scopeId !== live.scopeId || !Array.isArray(snapshot.maps)) {
        throw new MultihogStateError('This map history is unavailable for the campaign.', 'HISTORY_MAP_UNAVAILABLE', 409);
    }
    const target = new Map(snapshot.maps.map(map => [map.publicId, map]));
    const ids = new Set([...live.maps.map(map => map.publicId), ...target.keys()]);
    const affectedIds = [];
    const books = new Set();
    for (const id of ids) {
        const row = database.prepare(`SELECT e.* FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
            WHERE e.public_id = ? AND s.scope_id = ?`).get(id, live.scopeId);
        if (!row) throw new MultihogStateError('A historical map entry no longer exists in this scope.', 'HISTORY_MAP_UNAVAILABLE', 409);
        const item = target.get(id);
        const current = readStoredMap(database, row.id);
        const nextDocument = item ? (item.document || item.map) : null;
        const nextIds = item?.operationIds || [];
        if ((!current && !nextDocument) || (current && nextDocument
            && JSON.stringify(current.document) === JSON.stringify(nextDocument)
            && JSON.stringify(current.operationIds) === JSON.stringify(nextIds))) continue;
        if (nextDocument) writeStoredMap(database, row.id, nextDocument, nextIds);
        else deleteStoredMap(database, row.id);
        database.prepare(`UPDATE entries SET revision = revision + 1, updated_at = ? WHERE id = ?`).run(now, row.id);
        books.add(Number(row.lorebook_id));
        affectedIds.push(id);
    }
    for (const id of books) database.prepare(`UPDATE lorebooks SET revision = revision + 1,
        projection_dirty = 1, updated_at = ? WHERE id = ?`).run(now, id);
    return { affectedIds, scopeId: live.scopeId, loreChanged: books.size > 0 };
}

export function recordTrackerHistory(database, chatId, priorMemo, now, limit) {
    let row;
    const stored = database.prepare("SELECT payload FROM multihog_components WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'").get(chatId);
    const tracker = { ...JSON.parse(stored?.payload || '{}'), currentMemo: priorMemo ?? '' };
    try { row = storeHistoryPair(database, memoHistoryValue(tracker), captureTrackerMaps(database, chatId), now); }
    catch (error) {
        if (error.code !== 'HISTORY_TOO_LARGE') throw error;
        replaceHistoryRows(database, chatId, []);
        replaceHistoryRows(database, chatId, [], true);
        pruneHistoryWithinTransaction(database, limit);
        return false;
    }
    replaceHistoryRows(database, chatId, [row, ...historyRows(database, chatId)]);
    replaceHistoryRows(database, chatId, [], true);
    pruneHistoryWithinTransaction(database, limit);
    return Boolean(database.prepare(`SELECT 1 FROM campaign_history WHERE campaign_key = ?
        AND position = 0 AND memo_checksum = ? AND map_checksum = ?`).get(chatId, row.memo_checksum, row.map_checksum));
}

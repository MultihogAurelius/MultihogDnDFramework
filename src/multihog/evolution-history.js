import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { extractDungeonMapSection, replaceDungeonMapSection, DUNGEON_MAP_OPERATION_IDS_KEY }
    from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { MultihogStateError } from './errors.js';
import { readHistoryBlob } from './tracker-history.js';

export const EVOLUTION_HISTORY_LIMIT = 16 * 1024 * 1024;
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
        : JSON.stringify(value ?? null);
const same = (a, b) => canonical(a) === canonical(b);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const SITE_FIELDS = new Set(['mapEvolutionLastFiredBySite', 'mapEvolutionBacklogBySite',
    'mapEvolutionThreadsBySite', 'mapEvolutionWorldReportApplications']);
const memberLeaf = (root, member) => root.present && root.value && Object.hasOwn(root.value, member)
    ? { present: true, value: root.value[member] } : { present: false };

function leaf(value, path) {
    for (const key of path.split('.')) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { present: false };
        value = value[key];
    }
    return { present: true, value };
}

/** Capture only operation-owned leaves and map sections, never whole campaign/books. */
export function captureEvolutionLeaves(repository, chatId, writes, loreOperations) {
    const database = repository.database;
    const config = repository.getComponent('campaign', chatId, 'campaign-config').value;
    const scopeId = String(config.lorebookScopeId || chatId);
    const components = [];
    for (const write of writes) {
        const value = repository.getComponent('campaign', chatId, write.component).value;
        for (const path of new Set(write.operations.map(operation => operation.path))) {
            components.push({ component: write.component, path, leaf: leaf(value, path) });
        }
    }
    const maps = [];
    for (const id of new Set((loreOperations || []).map(operation => operation.id).filter(Boolean))) {
        const row = database.prepare(`SELECT e.content, e.extra_json FROM entries e JOIN scope_books s
            ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? AND e.public_id = ?`).get(scopeId, id);
        if (!row) throw new MultihogStateError('Evolution history map is unavailable.', 'HISTORY_MAP_UNAVAILABLE', 409);
        maps.push({ id, map: extractDungeonMapSection(row.content),
            operationIds: JSON.parse(row.extra_json).extensions?.[DUNGEON_MAP_OPERATION_IDS_KEY] || [] });
    }
    return { scopeId, components, maps };
}

export function recordEvolutionHistory(repository, { id, chatId, writes, loreOperations, before, now, variantId = null, grouped = false }) {
    const database = repository.database;
    const after = captureEvolutionLeaves(repository, chatId, writes, loreOperations);
    let components = before.components.flatMap((item, index) => {
        const next = after.components[index].leaf;
        if (same(item.leaf, next)) return [];
        if (!SITE_FIELDS.has(item.path)) return [{ component: item.component, path: item.path, before: item.leaf, after: next }];
        return [...new Set([...Object.keys(item.leaf.value || {}), ...Object.keys(next.value || {})])]
            .flatMap(member => {
                const prior = memberLeaf(item.leaf, member), after = memberLeaf(next, member);
                return same(prior, after) ? [] : [{ component: item.component, path: item.path, member, before: prior, after }];
            });
    });
    let maps = before.maps.flatMap((item, index) => same(item, after.maps[index]) ? []
        : [{ id: item.id, before: item, after: after.maps[index] }]);
    const prior = database.prepare('SELECT * FROM multihog_evolution_history WHERE id = ?').get(id);
    // If an earlier tick lost its undo data to the quota, later ticks must not
    // manufacture a partial "whole simulation" baseline under that same ID.
    if (!prior && grouped && database.prepare(`SELECT 1 FROM multihog_generation_runs r
        JOIN multihog_generation_jobs j ON j.run_id = r.id WHERE r.chat_id = ? AND j.kind = 'map-evolution'
        AND j.status = 'succeeded' AND json_extract(r.prompt_snapshot_json, '$.manualEvolution.historyGroupId') = ? LIMIT 1`)
        .get(chatId, id)) return false;
    if (prior) {
        const latest = listEvolutionHistory(database, chatId)[0];
        const payload = readHistoryBlob(prior.compressed_payload, prior.raw_bytes, prior.checksum);
        if (prior.chat_id !== chatId || prior.undone || latest?.id !== id || payload.variantId !== variantId
            || payload.scopeId !== before.scopeId) {
            throw new MultihogStateError('The simulation history group is no longer current.', 'HISTORY_CONFLICT', 409);
        }
        const merge = (old, next, key) => {
            const values = new Map(old.map(item => [key(item), item]));
            for (const item of next) {
                const previous = values.get(key(item));
                if (previous && !same(previous.after, item.before)) {
                    throw new MultihogStateError('Simulation state was edited between ticks.', 'HISTORY_CONFLICT', 409);
                }
                values.set(key(item), previous ? { ...item, before: previous.before } : item);
            }
            return [...values.values()];
        };
        components = merge(payload.components, components, item => JSON.stringify([item.component, item.path, item.member ?? null]));
        maps = merge(payload.maps, maps, item => item.id);
    }
    database.prepare('DELETE FROM multihog_evolution_history WHERE chat_id = ? AND undone = 1').run(chatId);
    if (!components.length && !maps.length) return false;
    const raw = JSON.stringify({ version: 1, scopeId: before.scopeId, variantId, components, maps });
    if (Buffer.byteLength(raw) > EVOLUTION_HISTORY_LIMIT) {
        if (prior) database.prepare('DELETE FROM multihog_evolution_history WHERE id = ?').run(id);
        return false;
    }
    database.prepare(`INSERT INTO multihog_evolution_history
        (id, chat_id, compressed_payload, checksum, raw_bytes, undone, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET
        compressed_payload = excluded.compressed_payload, checksum = excluded.checksum, raw_bytes = excluded.raw_bytes`)
        .run(id, chatId, zlib.gzipSync(raw), hash(raw), Buffer.byteLength(raw), now);
    database.prepare(`DELETE FROM multihog_evolution_history WHERE chat_id = ? AND id NOT IN (
        SELECT id FROM multihog_evolution_history WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5)`)
        .run(chatId, chatId);
    let bytes = Number(database.prepare('SELECT coalesce(sum(raw_bytes + length(compressed_payload)), 0) AS bytes FROM multihog_evolution_history').get().bytes);
    for (const row of database.prepare('SELECT id, raw_bytes + length(compressed_payload) AS bytes FROM multihog_evolution_history ORDER BY created_at, rowid').all()) {
        if (bytes <= EVOLUTION_HISTORY_LIMIT) break;
        database.prepare('DELETE FROM multihog_evolution_history WHERE id = ?').run(row.id);
        bytes -= Number(row.bytes);
    }
    return Boolean(database.prepare('SELECT 1 FROM multihog_evolution_history WHERE id = ?').get(id));
}

export function listEvolutionHistory(database, chatId) {
    return database.prepare(`SELECT id, checksum AS token, undone, created_at AS createdAt FROM multihog_evolution_history
        WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC`).all(chatId)
        .map(row => ({ ...row, undone: Boolean(row.undone) }));
}

/** Verify the outgoing picture before preparing any restoration writes. */
export function prepareEvolutionHistory(repository, { chatId, id, token, action }) {
    const database = repository.database;
    const rows = listEvolutionHistory(database, chatId);
    const target = action === 'undo' ? rows.find(row => !row.undone) : [...rows].reverse().find(row => row.undone);
    if (!target || target.id !== id || target.token !== token) {
        throw new MultihogStateError('Evolution history changed. Reload before restoring.', 'HISTORY_CONFLICT', 409);
    }
    const row = database.prepare('SELECT * FROM multihog_evolution_history WHERE id = ? AND chat_id = ?').get(id, chatId);
    const payload = readHistoryBlob(row.compressed_payload, row.raw_bytes, row.checksum);
    if (payload.version !== 1) throw new MultihogStateError('Unsupported Evolution history.', 'HISTORY_CORRUPT', 503);
    const outgoing = action === 'undo' ? 'after' : 'before', incoming = action === 'undo' ? 'before' : 'after';
    const template = payload.components.reduce((writes, item) => {
        let write = writes.find(write => write.component === item.component);
        if (!write) writes.push(write = { component: item.component, operations: [] });
        if (!write.operations.some(operation => operation.path === item.path)) write.operations.push({ path: item.path });
        return writes;
    }, []);
    const live = captureEvolutionLeaves(repository, chatId, template, payload.maps.map(item => ({ id: item.id })));
    if (live.scopeId !== payload.scopeId) throw new MultihogStateError('Evolution scope changed.', 'HISTORY_CONFLICT', 409);
    for (const item of payload.components) {
        const value = live.components.find(value => value.component === item.component && value.path === item.path);
        const current = Object.hasOwn(item, 'member') ? memberLeaf(value.leaf, item.member) : value.leaf;
        if (!same(current, item[outgoing])) throw new MultihogStateError('An affected campaign field was edited after this pass.', 'HISTORY_CONFLICT', 409);
    }
    for (const item of payload.maps) if (!same(live.maps.find(value => value.id === item.id), item[outgoing])) {
        throw new MultihogStateError('An affected map was edited after this pass.', 'HISTORY_CONFLICT', 409);
    }
    const writes = template.map(write => ({ component: write.component,
        expectedRevision: repository.getComponent('campaign', chatId, write.component).revision,
        operations: write.operations.map(({ path }) => {
            const items = payload.components.filter(item => item.component === write.component && item.path === path);
            if (!Object.hasOwn(items[0], 'member')) return items[0][incoming].present
                ? { type: 'set', path, value: items[0][incoming].value } : { type: 'delete', path };
            const current = live.components.find(item => item.component === write.component && item.path === path).leaf;
            const value = { ...(current.value || {}) };
            for (const item of items) {
                if (item[incoming].present) Object.defineProperty(value, item.member,
                    { value: item[incoming].value, enumerable: true, configurable: true, writable: true });
                else delete value[item.member];
            }
            return { type: 'set', path, value };
        }) }));
    const operations = [], expectedBookRevisions = {};
    for (const item of payload.maps) {
        const row = database.prepare(`SELECT e.content, b.name, b.revision FROM entries e JOIN lorebooks b
            ON b.id = e.lorebook_id WHERE e.public_id = ?`).get(item.id);
        expectedBookRevisions[row.name] = Number(row.revision);
        operations.push({ op: 'replace', id: item.id, content: replaceDungeonMapSection(row.content, item[incoming].map) },
            { op: 'patch', id: item.id, extensions: { [DUNGEON_MAP_OPERATION_IDS_KEY]: item[incoming].operationIds } });
    }
    return { writes, operations, expectedBookRevisions, scopeId: payload.scopeId, variantId: payload.variantId };
}

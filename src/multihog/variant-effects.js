/**
 * Derived state owned by one message variant.
 *
 * Post-turn writes record the before/after of each affected component field,
 * lore-scope field, and lore entry. A later variant inherits that picture, and
 * the first time a field changes, every earlier variant of the message is
 * stamped with the value it still represented. Selecting a variant checks the
 * live rows against the outgoing picture, then writes the incoming picture.
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pruneVariantEffectData } from './effect-retention.js';
import { renameBookList, renameEntryBookReferences } from '../lorebooks/book-references.js';
import { readEntrySnapshot, restoreEntrySnapshot } from '../lorebooks/entry-snapshot.js';
import { splitEmbeddedCore } from '../lorebooks/entity-fields.js';
import { orderSnapshotsForRestore } from '../lorebooks/location-tree.js';
import { splitEmbeddedMap } from '../lorebooks/map-store.js';

import { LORE_SCOPE_STATE_KEYS } from '../../public/scripts/multihog/schema-registry.js';
import { ChatStateError } from '../chat-state/errors.js';

function checksum(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

function same(left, right) {
    return canonical(left) === canonical(right);
}

function emptyEffect() {
    return { version: 1, components: {}, lore: null };
}

function textOf(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    return Buffer.from(value).toString('utf8');
}

function leaf(value, path) {
    const parts = String(path || '').split('.').filter(Boolean);
    let cursor = value;
    for (const part of parts) {
        if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, part)) return { present: false };
        cursor = cursor[part];
    }
    return { present: true, value: clone(cursor) };
}

function sameLeaf(left, right) {
    return Boolean(left?.present) === Boolean(right?.present) && same(left?.value, right?.value);
}

function assignPath(target, path, fieldLeaf) {
    const parts = String(path || '').split('.').filter(Boolean);
    if (!parts.length) return;
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
        if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) cursor[part] = {};
        cursor = cursor[part];
    }
    if (!fieldLeaf?.present) delete cursor[parts.at(-1)];
    else cursor[parts.at(-1)] = clone(fieldLeaf.value);
}

function readEffectRow(database, variantId) {
    return database.prepare(`SELECT e.variant_id, e.chat_id, e.effect_json, e.checksum, e.selected, e.raw_bytes,
        e.invalidated_at, b.compressed_json FROM multihog_variant_effect_sets e LEFT JOIN multihog_variant_effect_blobs b
        ON b.checksum = e.checksum WHERE e.variant_id = ?`).get(variantId) || null;
}

export function isSelectedVariantForChat(database, variantId, chatId) {
    return Boolean(database.prepare(`SELECT 1 FROM multihog_message_variants v
        JOIN multihog_variant_selection s ON s.message_id = v.message_id AND s.variant_id = v.id
        WHERE v.id = ? AND v.chat_id = ?`).get(variantId, chatId));
}

function assertSelectedVariant(database, variantId, chatId) {
    if (!isSelectedVariantForChat(database, variantId, chatId)) {
        throw new ChatStateError('The owning swipe is no longer selected for this chat.',
            'VARIANT_TARGET_CONFLICT', 409, { variantId, chatId });
    }
}

function parseEffect(row) {
    if (!row) return null;
    let text;
    try {
        text = row.effect_json?.length ? textOf(row.effect_json)
            : zlib.gunzipSync(row.compressed_json, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
    } catch {
        throw new ChatStateError('The stored derived-state record cannot be decoded.', 'VARIANT_EFFECT_CHECKSUM', 409, { variantId: row.variant_id });
    }
    if (Buffer.byteLength(text) !== Number(row.raw_bytes)) {
        throw new ChatStateError('The stored derived-state record has an invalid length.', 'VARIANT_EFFECT_CHECKSUM', 409, { variantId: row.variant_id });
    }
    if (checksum(text) !== row.checksum) {
        throw new ChatStateError('The stored derived-state record failed its checksum.', 'VARIANT_EFFECT_CHECKSUM', 409, {
            variantId: row.variant_id,
        });
    }
    const effect = JSON.parse(text);
    effect.components ||= {};
    return effect;
}

export function readVariantEffect(database, variantId) { return parseEffect(readEffectRow(database, variantId)); }

/** Book labels are mutable references inside bounded effect caches, not variant identities. */
export function renameVariantBookReferences(database, oldName, newName, now) {
    for (const row of database.prepare('SELECT variant_id, chat_id, invalidated_at FROM multihog_variant_effect_sets').all()) {
        const effect = readVariantEffect(database, row.variant_id);
        if (!effect?.lore) continue;
        let changed = false;
        for (const field of Object.values(effect.lore.entries || {})) {
            changed = renameEntryBookReferences(field, oldName, newName) || changed;
        }
        for (const leaf of Object.values(effect.lore.scopeFields?.campaignBooks || {})) {
            const next = renameBookList(leaf.value, oldName, newName);
            if (next === leaf.value) continue;
            leaf.value = next;
            changed = true;
        }
        if (!changed) continue;
        writeEffect(database, { variantId: row.variant_id, chatId: row.chat_id, effect, now });
        database.prepare('UPDATE multihog_variant_effect_sets SET invalidated_at = ? WHERE variant_id = ?')
            .run(row.invalidated_at, row.variant_id);
    }
    pruneVariantEffectData(database);
}

/** Branch snapshots already passed source checksum validation and identity remapping. */
export function writeBranchVariantEffect(database, { chatId, variantId, effect, now }) {
    if (!database.isTransaction) throw new TypeError('Branch effects require an owning transaction.');
    if (!database.prepare('SELECT 1 FROM multihog_message_variants WHERE id = ? AND chat_id = ?').get(variantId, chatId)) {
        throw new ChatStateError('The cloned variant belongs to another campaign.', 'BRANCH_VARIANT_MISSING', 409);
    }
    writeEffect(database, { chatId, variantId, effect, now });
}

function writeEffect(database, { variantId, chatId, effect, now }) {
    const text = JSON.stringify(effect);
    if (Buffer.byteLength(text) > 64 * 1024 * 1024) throw new ChatStateError('The derived-state record exceeds its safety limit.', 'VARIANT_EFFECT_TOO_LARGE', 413);
    const hash = checksum(text);
    const prior = database.prepare('SELECT checksum FROM multihog_variant_effect_sets WHERE variant_id = ?').get(variantId)?.checksum;
    database.prepare(`INSERT INTO multihog_variant_effect_blobs(checksum, compressed_json, raw_bytes)
        VALUES (?, ?, ?) ON CONFLICT(checksum) DO NOTHING`).run(hash, zlib.gzipSync(text), Buffer.byteLength(text));
    const selected = database.prepare('SELECT 1 AS ok FROM multihog_variant_selection WHERE variant_id = ?').get(variantId) ? 1 : 0;
    database.prepare(`INSERT INTO multihog_variant_effect_sets(
        variant_id, chat_id, effect_json, checksum, raw_bytes, selected, invalidated_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
    ON CONFLICT(variant_id) DO UPDATE SET effect_json = excluded.effect_json, checksum = excluded.checksum,
        raw_bytes = excluded.raw_bytes, selected = excluded.selected, invalidated_at = NULL, updated_at = excluded.updated_at`)
        .run(variantId, chatId, Buffer.alloc(0), hash, Buffer.byteLength(text), selected, now, now);
    if (prior && prior !== hash) database.prepare(`DELETE FROM multihog_variant_effect_blobs WHERE checksum = ?
        AND NOT EXISTS (SELECT 1 FROM multihog_variant_effect_sets WHERE checksum = ?)`).run(prior, prior);
}

function siblingVariantIds(database, variantId) {
    return database.prepare(`SELECT id FROM multihog_message_variants
        WHERE message_id = (SELECT message_id FROM multihog_message_variants WHERE id = ?) AND id <> ?`)
        .all(variantId, variantId).map(row => row.id);
}

function ensureEffect(database, variantId, chatId, now) {
    const row = readEffectRow(database, variantId);
    if (row) return parseEffect(row);
    const effect = emptyEffect();
    writeEffect(database, { variantId, chatId, effect, now });
    return effect;
}

function stampField(effect, bucket, key, beforeLeaf) {
    const fields = bucket.fields || (bucket.fields = {});
    if (fields[key]) return false;
    fields[key] = { before: clone(beforeLeaf), after: clone(beforeLeaf) };
    return true;
}

function rememberField(effect, component, path, beforeLeaf, afterLeaf) {
    const bucket = effect.components[component] || (effect.components[component] = { fields: {} });
    const existing = bucket.fields[path];
    if (!existing) {
        bucket.fields[path] = { before: clone(beforeLeaf), after: clone(afterLeaf) };
        return true;
    }
    existing.after = clone(afterLeaf);
    return false;
}

function rememberLore(effect, scopeId) {
    if (!effect.lore) effect.lore = { scopeId, scopeFields: {}, entries: {} };
    return effect.lore;
}

/**
 * Copy the currently selected variant's derived picture onto a new variant,
 * so a swipe starts from the world the previous swipe left behind.
 */
export function inheritVariantEffect(database, { fromVariantId, toVariantId, chatId, now = Date.now() }) {
    if (!fromVariantId || !toVariantId || fromVariantId === toVariantId) return;
    const targetRow = readEffectRow(database, toVariantId);
    if (targetRow && targetRow.invalidated_at == null && Number(targetRow.raw_bytes) > 0) {
        database.prepare('UPDATE multihog_variant_effect_sets SET selected = CASE WHEN variant_id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE variant_id IN (?, ?)')
            .run(toVariantId, now, fromVariantId, toVariantId);
        return;
    }
    const sourceRow = readEffectRow(database, fromVariantId);
    const source = sourceRow && sourceRow.invalidated_at == null && Number(sourceRow.raw_bytes) > 0
        ? parseEffect(sourceRow) : null;
    if (!source) {
        writeEffect(database, { variantId: fromVariantId, chatId, effect: emptyEffect(), now });
        writeEffect(database, { variantId: toVariantId, chatId, effect: emptyEffect(), now });
    } else {
        const inherited = clone(source);
        // Every swipe of one message shares its original pre-turn baseline.
        // Only the after-picture is inherited for fields the new swipe leaves
        // untouched. Replacing before with the preceding swipe's after would
        // make historical rewind/rebuild apply the same turn twice.
        writeEffect(database, { variantId: toVariantId, chatId, effect: inherited, now });
    }
    database.prepare('UPDATE multihog_variant_effect_sets SET selected = CASE WHEN variant_id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE variant_id IN (?, ?)')
        .run(toVariantId, now, fromVariantId, toVariantId);
    pruneVariantEffectData(database);
}

function stampSiblings(database, { variantId, chatId, now, applyStamp }) {
    for (const siblingId of siblingVariantIds(database, variantId)) {
        if (database.prepare('SELECT invalidated_at FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(siblingId)?.invalidated_at != null) continue;
        const effect = ensureEffect(database, siblingId, chatId, now);
        if (!applyStamp(effect)) continue;
        writeEffect(database, { variantId: siblingId, chatId, effect, now });
    }
}

/** The caller has already restored the outgoing timeline inside its transaction. */
export function resetVariantEffectForRebuild(database, { variantId, chatId, now }) {
    writeEffect(database, { variantId, chatId, now, effect: emptyEffect() });
}

export function variantEffectNeedsRebuild(database, variantId) {
    const row = database.prepare('SELECT invalidated_at FROM multihog_variant_effect_sets WHERE variant_id = ?').get(variantId);
    return !row || row.invalidated_at != null;
}

/** Record component fields a post-turn write changed for the variant that owns the run. */
export function recordComponentEffect(database, { variantId, chatId, component, before, after, paths, now = Date.now() }) {
    if (!variantId || !chatId || !component) return;
    assertSelectedVariant(database, variantId, chatId);
    const effect = parseEffect(readEffectRow(database, variantId)) || emptyEffect();
    const fresh = [];
    let dirty = false;
    for (const path of paths || []) {
        const beforeLeaf = leaf(before, path);
        const afterLeaf = leaf(after, path);
        if (sameLeaf(beforeLeaf, afterLeaf)) continue;
        dirty = true;
        if (rememberField(effect, component, path, beforeLeaf, afterLeaf)) fresh.push({ path, beforeLeaf });
    }
    if (!dirty) return;
    writeEffect(database, { variantId, chatId, effect, now });
    stampSiblings(database, {
        variantId, chatId, now, applyStamp: sibling => {
            let changed = false;
            for (const field of fresh) {
                changed = stampField(sibling, sibling.components[component] || (sibling.components[component] = { fields: {} }), field.path, field.beforeLeaf) || changed;
            }
            return changed;
        },
    });
    pruneVariantEffectData(database);
}

function entryIdentity(snapshot) {
    if (!snapshot) return null;
    return {
        publicId: snapshot.publicId,
        book: snapshot.book,
        category: snapshot.category,
        role: snapshot.role || 'lore',
        label: snapshot.label,
        parentPublicId: snapshot.parentPublicId ?? null,
        content: snapshot.content,
        keywords: (snapshot.keywords || []).map(keyword => [keyword.kind, keyword.ordinal, keyword.value]),
        fields: snapshot.fields || [],
        map: snapshot.map ?? null,
    };
}

/** Older effects stored the map and entity fields in the entry body. */
function upgradeEffectEntry(snapshot) {
    if (!snapshot) return snapshot;
    let updated = snapshot;
    if (!Object.hasOwn(snapshot, 'map') && snapshot.category === 'LOC') {
        const { content, extra, map } = splitEmbeddedMap(snapshot.content, snapshot.label, JSON.parse(snapshot.extraJson || '{}'));
        if (map) {
            updated = { ...updated, content, extraJson: JSON.stringify(extra),
                map: { ...map, hostEntryId: null, hostEntryPublicId: null, hostAreaId: null } };
        }
    }
    if (!Object.hasOwn(snapshot, 'fields')) {
        const { hasCore, content, fields } = splitEmbeddedCore(updated.content);
        if (hasCore) updated = { ...updated, content, fields };
    }
    return updated;
}

/** Record lore scope fields and entry snapshots changed for the owning variant. */
export function recordLoreEffect(database, {
    variantId, chatId, scopeId, scopeBefore = {}, scopeAfter = {}, entriesBefore = {}, entriesAfter = {}, now = Date.now(),
}) {
    if (!variantId || !chatId || !scopeId) return;
    assertSelectedVariant(database, variantId, chatId);
    const effect = parseEffect(readEffectRow(database, variantId)) || emptyEffect();
    const lore = rememberLore(effect, scopeId);
    const freshScope = [];
    const freshEntries = [];
    let dirty = false;
    for (const key of LORE_SCOPE_STATE_KEYS) {
        const beforeLeaf = Object.hasOwn(scopeBefore || {}, key)
            ? { present: true, value: clone(scopeBefore[key]) }
            : { present: false };
        const afterLeaf = Object.hasOwn(scopeAfter || {}, key)
            ? { present: true, value: clone(scopeAfter[key]) }
            : { present: false };
        if (sameLeaf(beforeLeaf, afterLeaf)) continue;
        dirty = true;
        if (!lore.scopeFields[key]) {
            lore.scopeFields[key] = { before: beforeLeaf, after: afterLeaf };
            freshScope.push({ key, beforeLeaf });
        } else lore.scopeFields[key].after = afterLeaf;
    }
    const ids = new Set([...Object.keys(entriesBefore || {}), ...Object.keys(entriesAfter || {})]);
    for (const id of ids) {
        const beforeSnapshot = entriesBefore?.[id] ?? null;
        const afterSnapshot = entriesAfter?.[id] ?? null;
        if (same(entryIdentity(beforeSnapshot), entryIdentity(afterSnapshot))) continue;
        dirty = true;
        if (!lore.entries[id]) {
            lore.entries[id] = { before: clone(beforeSnapshot), after: clone(afterSnapshot) };
            freshEntries.push({ id, before: beforeSnapshot });
        } else lore.entries[id].after = clone(afterSnapshot);
    }
    if (!dirty) return;
    writeEffect(database, { variantId, chatId, effect, now });
    stampSiblings(database, {
        variantId, chatId, now, applyStamp: sibling => {
            const siblingLore = rememberLore(sibling, scopeId);
            let changed = false;
            for (const field of freshScope) {
                if (siblingLore.scopeFields[field.key]) continue;
                siblingLore.scopeFields[field.key] = { before: clone(field.beforeLeaf), after: clone(field.beforeLeaf) };
                changed = true;
            }
            for (const field of freshEntries) {
                if (siblingLore.entries[field.id]) continue;
                siblingLore.entries[field.id] = { before: clone(field.before), after: clone(field.before) };
                changed = true;
            }
            return changed;
        },
    });
    pruneVariantEffectData(database);
}

function readComponent(database, chatId, component) {
    const row = database.prepare(`SELECT revision, payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = ?`).get(chatId, component);
    return { revision: Number(row?.revision || 0), value: row ? JSON.parse(row.payload) : {} };
}

function readScope(database, scopeId) {
    const row = database.prepare('SELECT state_json AS stateJson, revision FROM scope_state WHERE scope_id = ?').get(scopeId);
    return { revision: Number(row?.revision || 0), value: row ? JSON.parse(row.stateJson) : {} };
}

function assertLeaf(actual, expected, details) {
    const actualLeaf = actual;
    if (!sameLeaf(actualLeaf, expected)) {
        throw new ChatStateError('Derived state no longer matches the selected swipe. Reload before switching.',
            'VARIANT_EFFECT_CONFLICT', 409, details);
    }
}

function componentNames(effect) {
    return Object.keys(effect?.components || {});
}

function targetFor(outgoingField, incomingField) {
    if (incomingField) return incomingField.after;
    return outgoingField.before;
}

const ACTIVATION_FIELDS = new Set(['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys']);

/** Undo membership changes while retaining later activations and deactivations of other entries. */
function rewindActivationKeys(actual, after, before, protectedKeys = new Set()) {
    const previous = new Set(before.value || []);
    const recorded = new Set(after.value || []);
    const current = actual.value || [];
    if (sameLeaf(actual, after) && !current.some(key => protectedKeys.has(key) && !previous.has(key))) return before;

    const reverted = new Set(current.filter(key => previous.has(key) || !recorded.has(key) || protectedKeys.has(key)));
    for (const key of previous) {
        if (!recorded.has(key)) reverted.add(key);
    }
    return before.present || reverted.size ? { present: true, value: [...reverted] } : { present: false };
}

function ensureBook(database, name, now) {
    let book = database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
    if (!book) {
        const info = database.prepare(`INSERT INTO lorebooks(name, metadata_json, revision, projection_dirty, created_at, updated_at)
            VALUES (?, '{}', 1, 1, ?, ?)`).run(name, now, now);
        book = { id: Number(info.lastInsertRowid) };
    }
    return book;
}

function applyEntry(database, scopeId, publicId, snapshot, now) {
    const current = readEntrySnapshot(database, publicId);
    if (same(entryIdentity(current), entryIdentity(snapshot))) return false;
    if (current) {
        database.prepare('UPDATE lorebooks SET projection_dirty = 1, revision = revision + 1, updated_at = ? WHERE name = ? COLLATE NOCASE')
            .run(now, current.book);
        database.prepare('DELETE FROM entries WHERE public_id = ? COLLATE NOCASE').run(publicId);
    }
    if (!snapshot) return true;
    const book = ensureBook(database, snapshot.book, now);
    restoreEntrySnapshot(database, {
        bookId: book.id,
        snapshot,
        revision: Math.max(1, Number(snapshot.revision) || 1),
        createdAt: snapshot.createdAt || now,
        updatedAt: now,
    });
    if (scopeId) {
        database.prepare(`INSERT INTO scope_books(scope_id, lorebook_id, created_at) VALUES (?, ?, ?)
            ON CONFLICT(scope_id, lorebook_id) DO NOTHING`).run(scopeId, book.id, now);
    }
    database.prepare('UPDATE lorebooks SET projection_dirty = 1, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(now, book.id);
    return true;
}

function writeComponent(database, chatId, component, value, now) {
    const payload = JSON.stringify(value ?? {});
    const current = database.prepare(`SELECT revision FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = ?`).get(chatId, component);
    const revision = Number(current?.revision || 0) + 1;
    database.prepare(`INSERT INTO multihog_components(
        scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at
    ) VALUES ('campaign', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET revision = excluded.revision,
        payload = excluded.payload, checksum = excluded.checksum, mutation_id = excluded.mutation_id,
        updated_at = excluded.updated_at`)
        .run(chatId, component, revision, payload, checksum(payload), `variant-effect:${chatId}`, now);
    return revision;
}

/**
 * Check the outgoing variant's derived rows and write the incoming variant's
 * rows. Caller supplies the open transaction.
 */
export function applyVariantDerivedState(database, { chatId, outgoingVariantId, incomingVariantId, allowAlreadyReverted = false, now = Date.now() }) {
    const outgoing = parseEffect(readEffectRow(database, outgoingVariantId));
    const incoming = incomingVariantId ? parseEffect(readEffectRow(database, incomingVariantId)) : emptyEffect();
    if (!outgoing && !incomingVariantId) return { componentRevisions: {}, loreChanged: false };
    if (!incoming) {
        throw new ChatStateError('This swipe has no derived-state record, so it cannot be selected safely.',
            'VARIANT_EFFECTS_MISSING', 409, { variantId: incomingVariantId });
    }
    const componentRevisions = {};
    const names = new Set([...componentNames(outgoing), ...componentNames(incoming)]);
    const componentTargets = new Map();
    for (const component of names) {
        const current = readComponent(database, chatId, component);
        const outgoingFields = outgoing?.components?.[component]?.fields || {};
        const incomingFields = incoming.components?.[component]?.fields || {};
        const paths = new Set([...Object.keys(outgoingFields), ...Object.keys(incomingFields)]);
        const next = clone(current.value);
        const memoChange = outgoingFields.currentMemo;
        const memoAlreadyRestored = allowAlreadyReverted && component === 'tracker' && memoChange
            && sameLeaf(leaf(current.value, 'currentMemo'), memoChange.before);
        let changed = false;
        for (const path of paths) {
            const outgoingField = outgoingFields[path];
            const incomingField = incomingFields[path];
            const expected = outgoingField ? outgoingField.after : incomingField.before;
            const actual = leaf(current.value, path);
            const target = targetFor(outgoingField, incomingField);
            const matchesTarget = sameLeaf(actual, target);
            // Tracker history restores the prior memo and clears the displayed delta.
            const clearedDelta = memoAlreadyRestored && path === 'lastDelta' && actual.value === '';
            if (!clearedDelta && (!allowAlreadyReverted || !matchesTarget)) assertLeaf(actual, expected, { component, path });
            if (!matchesTarget) {
                assignPath(next, path, target);
                changed = true;
            }
        }
        if (changed) componentTargets.set(component, next);
    }
    let loreChanged = false;
    const outgoingLore = outgoing?.lore;
    const incomingLore = incoming.lore;
    if (outgoingLore?.scopeId && incomingLore?.scopeId && outgoingLore.scopeId !== incomingLore.scopeId) {
        throw new ChatStateError('The swipes record different lore scopes.', 'VARIANT_EFFECT_CONFLICT', 409, {
            outgoingScopeId: outgoingLore.scopeId, incomingScopeId: incomingLore.scopeId,
        });
    }
    const scopeId = incomingLore?.scopeId || outgoingLore?.scopeId || '';
    if (scopeId) {
        const currentScope = readScope(database, scopeId);
        const outgoingFields = outgoingLore?.scopeFields || {};
        const incomingFields = incomingLore?.scopeFields || {};
        const keys = new Set([...Object.keys(outgoingFields), ...Object.keys(incomingFields)]);
        const nextScope = clone(currentScope.value);
        const pinsAfterRewind = outgoingFields.pinnedRouterKeys
            ? outgoingFields.pinnedRouterKeys.before.value
            : currentScope.value.pinnedRouterKeys;
        const retainedPins = new Set(Array.isArray(pinsAfterRewind) ? pinsAfterRewind : []);
        let scopeChanged = false;
        for (const key of keys) {
            const outgoingField = outgoingFields[key];
            const incomingField = incomingFields[key];
            const expected = outgoingField ? outgoingField.after : incomingField.before;
            const actual = Object.hasOwn(currentScope.value, key)
                ? { present: true, value: currentScope.value[key] }
                : { present: false };
            let target = targetFor(outgoingField, incomingField);
            if (allowAlreadyReverted && !incomingVariantId && ACTIVATION_FIELDS.has(key)
                && [actual, expected, target].every(item => !item.present || (Array.isArray(item.value) && item.value.every(id => typeof id === 'string')))) {
                target = rewindActivationKeys(actual, expected, target, key === 'keywordActivatedKeys' ? undefined : retainedPins);
            } else if (!allowAlreadyReverted || !sameLeaf(actual, target)) {
                assertLeaf(actual, expected, { scopeId, path: key });
            }
            if (!sameLeaf(actual, target)) {
                if (target.present) nextScope[key] = clone(target.value);
                else delete nextScope[key];
                scopeChanged = true;
            }
        }
        const entryIds = new Set([
            ...Object.keys(outgoingLore?.entries || {}),
            ...Object.keys(incomingLore?.entries || {}),
        ]);
        const entryChanges = [...entryIds].map(id => {
            const outgoingField = outgoingLore?.entries?.[id];
            const incomingField = incomingLore?.entries?.[id];
            return { id,
                expected: upgradeEffectEntry(outgoingField ? outgoingField.after : incomingField.before),
                target: upgradeEffectEntry(incomingField ? incomingField.after : outgoingField.before),
            };
        });
        for (const { id, expected, target } of entryChanges) {
            const actual = readEntrySnapshot(database, id);
            if (allowAlreadyReverted && same(entryIdentity(actual), entryIdentity(target))) continue;
            if (allowAlreadyReverted && !target && retainedPins.has(id)) {
                throw new ChatStateError('This lore entry is pinned.', 'VARIANT_EFFECT_CONFLICT', 409, { entryId: id, pinned: true });
            }
            if (!same(entryIdentity(actual), entryIdentity(expected))) {
                throw new ChatStateError('Derived lore no longer matches the selected swipe. Reload before switching.',
                    'VARIANT_EFFECT_CONFLICT', 409, { entryId: id });
            }
        }
        if (scopeChanged) {
            const stateJson = JSON.stringify(nextScope);
            database.prepare(`INSERT INTO scope_state(scope_id, state_json, revision, updated_at)
                VALUES (?, ?, 1, ?) ON CONFLICT(scope_id) DO UPDATE SET state_json = excluded.state_json,
                revision = scope_state.revision + 1, updated_at = excluded.updated_at`).run(scopeId, stateJson, now);
            loreChanged = true;
        }
        const deletes = entryChanges.filter(item => !item.target);
        const writes = orderSnapshotsForRestore(entryChanges.filter(item => item.target).map(item => item.target));
        for (const item of deletes) {
            if (applyEntry(database, scopeId, item.id, null, now)) loreChanged = true;
        }
        for (const target of writes) {
            if (applyEntry(database, scopeId, target.publicId, target, now)) loreChanged = true;
        }
    }
    for (const [component, value] of componentTargets) {
        componentRevisions[component] = writeComponent(database, chatId, component, value, now);
    }
    return { componentRevisions, loreChanged };
}

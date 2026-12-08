import crypto from 'node:crypto';
import sanitize from 'sanitize-filename';
import { isDeepStrictEqual } from 'node:util';
import { ChatStateError } from '../chat-state/errors.js';
import { reserveLoreEntryIds } from '../lorebooks/entry-ids.js';
import { orderSnapshotsForRestore } from '../lorebooks/location-tree.js';
import { readEntryFields, roleForExtra, writeEntryFields } from '../lorebooks/entity-fields.js';
import { readStoredMap, writeStoredMap } from '../lorebooks/map-store.js';
import { applyVariantDerivedState, readVariantEffect, writeBranchVariantEffect, variantEffectNeedsRebuild } from './variant-effects.js';
import { rebuildProfile } from './derived-rebuild.js';
import { pruneVariantEffectData } from './effect-retention.js';

const copy = value => structuredClone(value);
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

// Earlier SQLite builds inherited a preceding swipe's after-picture as its
// before-picture. Never guess a historical baseline from contradictory records.
function assertSharedBranchBaselines(database, chatId) {
    const baselines = new Map();
    const rows = database.prepare(`SELECT v.id, v.message_id FROM multihog_message_variants v
        JOIN multihog_variant_slots s ON s.variant_id = v.id
        JOIN multihog_variant_effect_sets e ON e.variant_id = v.id
        WHERE v.chat_id = ? AND e.invalidated_at IS NULL`).all(chatId);
    for (const row of rows) {
        const effect = readVariantEffect(database, row.id);
        const fields = [];
        for (const [component, value] of Object.entries(effect?.components || {})) {
            for (const [path, field] of Object.entries(value.fields || {})) fields.push([['component', component, path], field.before]);
        }
        for (const [path, field] of Object.entries(effect?.lore?.scopeFields || {})) fields.push([['scope', effect.lore.scopeId, path], field.before]);
        for (const [id, field] of Object.entries(effect?.lore?.entries || {})) fields.push([['entry', id], field.before]);
        for (const [path, before] of fields) {
            const key = JSON.stringify([row.message_id, ...path]);
            if (baselines.has(key) && !isDeepStrictEqual(baselines.get(key), before)) {
                throw new ChatStateError('Stored swipes disagree about their original state. This branch cannot be created safely.',
                    'BRANCH_BASELINE_UNAVAILABLE', 409, { messageId: row.message_id });
            }
            baselines.set(key, before);
        }
    }
}

/** Inspect a historical picture in a rollback-only savepoint. No source write,
 * projection operation, receipt or recovery record escapes the savepoint. */
export function captureBranchBaseline(database, { chatId, boundary, boundaryVariantId, now }) {
    if (!database.isTransaction) throw new TypeError('Branch capture requires its owning transaction.');
    assertSharedBranchBaselines(database, chatId);
    database.exec('SAVEPOINT branch_baseline');
    try {
        const tail = database.prepare(`SELECT s.variant_id, e.invalidated_at, e.variant_id AS effect_id FROM chat_messages m
            JOIN multihog_variant_selection s ON s.message_id = m.message_id
            LEFT JOIN multihog_variant_effect_sets e ON e.variant_id = s.variant_id
            WHERE m.chat_id = ? AND m.ordinal > ? ORDER BY m.ordinal DESC`).all(chatId, boundary);
        for (const row of tail) {
            if (row.effect_id && row.invalidated_at !== null) {
                throw new ChatStateError('Historical branch state needs a derived-state rebuild first.', 'BRANCH_BASELINE_UNAVAILABLE', 409);
            }
            applyVariantDerivedState(database, { chatId, outgoingVariantId: row.variant_id, incomingVariantId: null, now });
        }
        const selected = database.prepare(`SELECT s.variant_id FROM chat_messages m JOIN multihog_variant_selection s
            ON s.message_id = m.message_id WHERE m.chat_id = ? AND m.ordinal = ?`).get(chatId, boundary)?.variant_id;
        const alternate = boundaryVariantId && boundaryVariantId !== selected;
        const needsRebuild = Boolean(alternate && variantEffectNeedsRebuild(database, boundaryVariantId));
        if (alternate) applyVariantDerivedState(database, { chatId, outgoingVariantId: selected,
            incomingVariantId: needsRebuild ? null : boundaryVariantId, now });
        const components = database.prepare(`SELECT component_name, payload FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? ORDER BY component_name`).all(chatId)
            .map(row => ({ name: row.component_name, value: JSON.parse(row.payload) }));
        const scopeId = String(components.find(row => row.name === 'campaign-config')?.value.lorebookScopeId || chatId);
        const scope = database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
        const idToPublicId = new Map();
        const rawBooks = database.prepare(`SELECT b.* FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id
            WHERE s.scope_id = ? ORDER BY b.id`).all(scopeId).map(book => ({ ...book,
            entries: database.prepare('SELECT * FROM entries WHERE lorebook_id = ? ORDER BY uid').all(book.id) }));
        for (const book of rawBooks) for (const entry of book.entries) idToPublicId.set(Number(entry.id), entry.public_id);
        const books = rawBooks.map(book => ({
            ...book,
            entries: book.entries.map(entry => ({
                ...entry,
                parentPublicId: entry.parent_id == null ? null : (idToPublicId.get(Number(entry.parent_id)) || null),
                fields: readEntryFields(database, entry.id),
                map: readStoredMap(database, entry.id),
                keywords: database.prepare('SELECT * FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal').all(entry.id),
            })),
        }));
        const effects = database.prepare(`SELECT m.message_id, v.id AS variant_id, v.payload_json, v.source_run_id, slot.swipe_id,
            CASE WHEN m.ordinal = ? AND ? IS NOT NULL THEN v.id = ? ELSE s.variant_id = v.id END AS selected,
            e.invalidated_at FROM chat_messages m
            JOIN multihog_variant_selection s ON s.message_id = m.message_id
            JOIN multihog_variant_slots slot ON slot.message_id = m.message_id
            JOIN multihog_message_variants v ON v.id = slot.variant_id
            LEFT JOIN multihog_variant_effect_sets e ON e.variant_id = v.id
            WHERE m.chat_id = ? AND m.ordinal <= ? ORDER BY m.ordinal`).all(boundary, boundaryVariantId || null,
                boundaryVariantId || null, chatId, boundary).map(row => {
            if (row.selected && row.invalidated_at != null && !(needsRebuild && row.variant_id === boundaryVariantId)) {
                throw new ChatStateError('Branch history needs a derived-state rebuild first.', 'BRANCH_BASELINE_UNAVAILABLE', 409);
            }
            const effect = row.invalidated_at == null ? readVariantEffect(database, row.variant_id) : null;
            if (effect?.lore?.scopeId && effect.lore.scopeId !== scopeId) {
                throw new ChatStateError('Branch effects belong to a different lore scope.', 'BRANCH_SCOPE_CONFLICT', 409);
            }
            return { messageId: row.message_id, sourceRunId: row.source_run_id, selected: Boolean(row.selected), swipeId: Number(row.swipe_id),
                payload: JSON.parse(row.payload_json), effect };
        });
        let profile = null;
        try { profile = rebuildProfile(database, chatId); }
        catch (error) { if (error.code !== 'REBUILD_PROFILE_REQUIRED') throw error; }
        if (needsRebuild && !profile) throw new ChatStateError('This branch needs a saved generation profile to rebuild its selected swipe.', 'REBUILD_PROFILE_REQUIRED', 409);
        const subjects = database.prepare('SELECT id, source_kind, source_key FROM multihog_visual_subjects WHERE chat_id = ? ORDER BY id').all(chatId);
        return { chatId, components, scopeId, scopeState: scope ? JSON.parse(scope.state_json) : {}, books, effects, subjects, profile, needsRebuild };
    } finally {
        database.exec('ROLLBACK TO branch_baseline');
        database.exec('RELEASE branch_baseline');
    }
}

/** Clone all live and historical identities before remapping values. Copied book
 * labels are human-readable; source book names and ownership are never changed. */
export function cloneBranchState(database, { baseline, targetChatId, name, mutationId, messageMap, createMessages, now }) {
    const names = new Set(baseline.books.map(book => book.name));
    const ids = new Map(baseline.books.flatMap(book => book.entries.map(entry => [entry.public_id, entry.id_prefix])));
    for (const row of baseline.effects) for (const [id, field] of Object.entries(row.effect?.lore?.entries || {})) {
        ids.set(id, field.after?.idPrefix || field.before?.idPrefix || id.split(':')[0]);
        for (const entry of [field.before, field.after]) if (entry) names.add(entry.book);
    }
    const allocated = ids.size ? reserveLoreEntryIds(database, ids.size) : [];
    const entryMap = {}, numericMap = {};
    [...ids].forEach(([id, prefix], index) => { entryMap[id] = `${prefix}:${allocated[index]}`; numericMap[id] = allocated[index]; });
    const currentNames = database.prepare('SELECT name FROM lorebooks').all().map(row => row.name);
    const usedNames = new Set(currentNames.map(name => name.toLowerCase()));
    const usedFiles = new Set(currentNames.map(name => sanitize(`${name}.json`).toLowerCase()));
    const bookMap = {};
    for (const original of names) {
        const characters = Array.from(sanitize(`${original} (${name})`));
        while (Buffer.byteLength(characters.join('')) > 200) characters.pop();
        const base = characters.join('') || 'Branch lore';
        let next = base, suffix = 2;
        while (usedNames.has(next.toLowerCase()) || usedFiles.has(sanitize(`${next}.json`).toLowerCase())) next = `${base} ${suffix++}`;
        usedNames.add(next.toLowerCase()); usedFiles.add(sanitize(`${next}.json`).toLowerCase()); bookMap[original] = next;
    }
    const subjectMap = Object.fromEntries((baseline.subjects || []).map(subject => [subject.id, crypto.randomUUID()]));
    const actorIds = new Set(Object.keys(baseline.components.find(component => component.name === 'tracker')?.value.memoActorBindings || {}));
    for (const subject of baseline.subjects || []) if (subject.source_kind === 'memo') actorIds.add(subject.source_key);
    for (const row of baseline.effects) for (const [path, field] of Object.entries(row.effect?.components?.tracker?.fields || {})) {
        if (path === 'memoActorBindings') for (const leaf of [field.before, field.after]) {
            for (const id of Object.keys(leaf?.value || {})) actorIds.add(id);
        }
    }
    const actorMap = Object.fromEntries([...actorIds].map(id => [id, crypto.randomUUID()]));
    const visualPathMap = Object.fromEntries(Object.entries(subjectMap).map(([source, target]) =>
        [`visualReferences.${source}`, `visualReferences.${target}`]));
    for (const subject of baseline.subjects || []) {
        database.prepare('INSERT INTO multihog_visual_subjects(id, chat_id, source_kind, source_key, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(subjectMap[subject.id], targetChatId, subject.source_kind, entryMap[subject.source_key] || actorMap[subject.source_key] || subject.source_key, now);
    }
    const sourceBookIds = {};
    const eligibleSourceBooks = new Set(baseline.books.filter(book => book.entries.some(entry => JSON.parse(entry.extra_json).extensions?.rpgSkeleton !== true)).map(book => book.id));
    const remap = (value, sourceSelection = false) => {
        if (sourceSelection && typeof value === 'number') {
            if (!sourceBookIds[value] || !eligibleSourceBooks.has(value)) throw new ChatStateError('A selected source book is unavailable in this branch baseline.', 'BRANCH_BASELINE_UNAVAILABLE', 409);
            return sourceBookIds[value];
        }
        if (typeof value === 'string') return entryMap[value] || bookMap[value] || messageMap[value] || subjectMap[value] || actorMap[value]
            || ([baseline.scopeId, baseline.chatId].includes(value) ? targetChatId : value.replace(/\b[A-Z][A-Z0-9_]{0,31}:[1-9]\d*\b/g, id => entryMap[id] || id));
        if (Array.isArray(value)) return value.map(item => remap(item, sourceSelection));
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [entryMap[key] || bookMap[key] || messageMap[key] || subjectMap[key] || actorMap[key] || visualPathMap[key] || key,
            remap(item, sourceSelection || key === 'worldProgressionSkeletonLorebookFilter')]));
        return value;
    };
    for (const book of baseline.books) {
        const result = database.prepare(`INSERT INTO lorebooks(name, metadata_json, revision, projection_dirty, created_at, updated_at)
            VALUES (?, ?, 1, 1, ?, ?)`).run(bookMap[book.name], JSON.stringify(remap(JSON.parse(book.metadata_json))), now, now);
        const bookId = Number(result.lastInsertRowid);
        sourceBookIds[book.id] = bookId;
        database.prepare('INSERT INTO scope_books(scope_id, lorebook_id, created_at) VALUES (?, ?, ?)').run(targetChatId, bookId, now);
    }
    const allClonedEntries = orderSnapshotsForRestore(baseline.books.flatMap(book => book.entries.map(entry => ({
        ...entry,
        publicId: entry.public_id,
        bookId: sourceBookIds[book.id],
    }))));
    for (const entry of allClonedEntries) {
        const publicId = entryMap[entry.public_id];
        const extra = remap(JSON.parse(entry.extra_json));
        const nextParentId = entry.parentPublicId ? numericMap[entry.parentPublicId] ?? null : null;
        const role = entry.role || roleForExtra(extra);
        database.prepare(`INSERT INTO entries(id, public_id, id_prefix, lorebook_id, uid, category, role, label,
            normalized_label, parent_id, content, extra_json, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
            .run(numericMap[entry.public_id], publicId, entry.id_prefix, entry.bookId, entry.uid, entry.category, role,
                entry.label, entry.normalized_label, nextParentId, remap(entry.content), JSON.stringify(extra), now, now);
        for (const keyword of entry.keywords) database.prepare(`INSERT INTO entry_keywords(entry_id, kind, ordinal, value, normalized_value)
            VALUES (?, ?, ?, ?, ?)`).run(numericMap[entry.public_id], keyword.kind, keyword.ordinal, keyword.value, keyword.normalized_value);
        if (Array.isArray(entry.fields) && entry.fields.length) {
            writeEntryFields(database, numericMap[entry.public_id], entry.fields.map(item => ({ key: item.key, value: remap(item.value) })));
        }
        if (entry.map) {
            const hosting = entry.map.hostEntryPublicId
                ? { hostEntryId: numericMap[entry.map.hostEntryPublicId] ?? null, hostAreaId: entry.map.hostAreaId || null }
                : null;
            writeStoredMap(database, numericMap[entry.public_id], remap(entry.map.document), entry.map.operationIds, hosting);
        }
    }
    database.prepare('INSERT INTO scope_state(scope_id, state_json, revision, updated_at) VALUES (?, ?, 1, ?)')
        .run(targetChatId, JSON.stringify(remap(baseline.scopeState)), now);
    const components = baseline.components.map(component => ({ ...component, value: remap(component.value) }));
    if (!components.some(component => component.name === 'campaign-config')) components.push({ name: 'campaign-config', value: {} });
    for (const component of components) {
        if (component.name === 'campaign-config') component.value.lorebookScopeId = targetChatId;
        const payload = JSON.stringify(component.value);
        database.prepare(`INSERT INTO multihog_components(scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at)
            VALUES ('campaign', ?, ?, 1, ?, ?, ?, ?)`).run(targetChatId, component.name, payload, hash(payload), `${mutationId}:${component.name}`, now);
    }
    createMessages(remap);
    for (const row of baseline.effects) {
        const targetMessageId = messageMap[row.messageId];
        let variantId;
        if (row.selected) variantId = database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(targetMessageId)?.variant_id;
        else {
            variantId = crypto.randomUUID();
            const payload = JSON.stringify(remap(row.payload));
            database.prepare(`INSERT INTO multihog_message_variants(id, chat_id, message_id, payload_json, checksum, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`).run(variantId, targetChatId, targetMessageId, payload, hash(payload), now);
            database.prepare('INSERT INTO multihog_variant_slots(message_id, swipe_id, variant_id) VALUES (?, ?, ?)')
                .run(targetMessageId, row.swipeId, variantId);
        }
        if (!variantId) throw new ChatStateError('The branch variant could not be identified.', 'BRANCH_VARIANT_MISSING', 409);
        if (row.sourceRunId) database.prepare('UPDATE multihog_message_variants SET source_run_id=? WHERE id=?').run(row.sourceRunId, variantId);
        if (!row.effect) continue;
        const effect = remap(copy(row.effect));
        for (const [oldId, field] of Object.entries(row.effect.lore?.entries || {})) {
            const nextField = effect.lore.entries[entryMap[oldId]];
            for (const side of ['before', 'after']) if (field[side]) {
                nextField[side].id = numericMap[oldId];
                nextField[side].publicId = entryMap[oldId];
                if (field[side].parentPublicId) nextField[side].parentId = numericMap[field[side].parentPublicId] ?? nextField[side].parentId;
                if (field[side].map?.hostEntryPublicId) {
                    nextField[side].map.hostEntryId = numericMap[field[side].map.hostEntryPublicId] ?? nextField[side].map.hostEntryId;
                }
            }
        }
        writeBranchVariantEffect(database, { chatId: targetChatId, variantId, effect, now });
    }
    if (baseline.profile) {
        const profile = JSON.stringify(baseline.profile);
        database.prepare('INSERT INTO multihog_rebuild_profiles(chat_id, profile_json, checksum, updated_at) VALUES (?, ?, ?, ?)')
            .run(targetChatId, profile, hash(profile), now);
    }
    pruneVariantEffectData(database);
    return { scopeId: targetChatId, bookMap, entryMap, subjectMap };
}

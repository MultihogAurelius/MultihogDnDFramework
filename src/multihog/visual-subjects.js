import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { memoActors, actorName, validateMemoActorBindings } from './memo-actors.js';
import { buildLocationPath } from '../lorebooks/location-tree.js';
import { formatEntityBody, readEntryFields } from '../lorebooks/entity-fields.js';
import { normalizeLocationPath } from '../../public/scripts/multihog/location-path.js';
import { extractFooterLocation } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
export { visualMemoBlocks } from './memo-actors.js';

const invalid = (message, code = 'INVALID_VISUAL_SUBJECT', status = 400) => { throw new MultihogStateError(message, code, status); };
const normalized = text => String(text || '').normalize('NFKC').replace(/\s*::\s*/g, ' :: ').trim().toLocaleLowerCase();
const actorLabel = text => normalized(String(text || '').replace(/\s*\(.*?\)/g, ''));
const portraitKey = text => String(text || '').trim().toLowerCase();
const checksum = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function visualCampaign(database, chatId) {
    const rows = database.prepare(`SELECT component_name, revision, payload, checksum FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name IN ('campaign-config', 'tracker')`).all(chatId);
    const components = Object.fromEntries(rows.map(row => {
        let value;
        try {
            if (crypto.createHash('sha256').update(row.payload).digest('hex') !== row.checksum) throw new Error('checksum');
            value = JSON.parse(row.payload);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape');
        } catch {
            invalid('The committed visual source component failed verification.', 'COMPONENT_CORRUPT', 503);
        }
        return [row.component_name, { revision: Number(row.revision), value }];
    }));
    const configuration = components['campaign-config'] || { revision: 0, value: {} };
    const tracker = components.tracker || { revision: 0, value: {} };
    return { components, configuration, tracker, scopeId: String(configuration.value.lorebookScopeId || chatId) };
}


function scopedEntry(database, scopeId, entryId) {
    return database.prepare(`SELECT e.id, e.public_id, e.label, e.parent_id, e.category, e.content, e.revision, b.revision AS book_revision
        FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id JOIN lorebooks b ON b.id = e.lorebook_id
        WHERE s.scope_id = ? AND e.public_id = ?`).get(scopeId, entryId);
}

function findExistingSceneSubjectKey(database, chatId, targetLabel) {
    const want = normalized(normalizeLocationPath(targetLabel));
    if (!want) return null;
    for (const row of database.prepare("SELECT source_key FROM multihog_visual_subjects WHERE chat_id = ? AND source_kind = 'scene'").all(chatId)) {
        if (normalized(normalizeLocationPath(row.source_key)) === want) return row.source_key;
    }
    return null;
}

function hasCommittedSceneLocation(database, chatId, trackerValue, targetLabel) {
    const want = normalized(normalizeLocationPath(targetLabel));
    if (!want) return false;
    const memoLoc = String(trackerValue?.currentMemo || '').match(/Location:\s*([^)\n]+)/i)?.[1]?.trim() || '';
    if (memoLoc && normalized(normalizeLocationPath(memoLoc)) === want) return true;
    const rows = database.prepare(`SELECT payload_json FROM chat_messages WHERE chat_id = ?
        AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
        ORDER BY ordinal DESC LIMIT 100`).all(chatId);
    for (const row of rows) {
        let message;
        try { message = JSON.parse(row.payload_json); } catch { continue; }
        const found = extractFooterLocation(message.mes || message.content || '');
        if (found && normalized(normalizeLocationPath(found)) === want) return true;
    }
    return false;
}

function inspectSource(database, chatId, sourceKind, sourceKey) {
    const campaign = visualCampaign(database, chatId);
    if (sourceKind === 'lore') {
        const entry = scopedEntry(database, campaign.scopeId, sourceKey);
        if (!entry || !['NPC', 'LOC'].includes(entry.category)) invalid('The visual lore subject is no longer in this campaign.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
        const path = entry.category === 'LOC' ? buildLocationPath(database, entry) : entry.label;
        const fields = readEntryFields(database, entry.id);
        return { ...campaign, label: path, content: formatEntityBody(fields, entry.content), category: entry.category,
            entryId: entry.public_id, entryRevision: Number(entry.revision), bookRevision: Number(entry.book_revision),
            field: entry.category === 'LOC' ? 'customLocationImages' : 'customPortraits',
            key: entry.category === 'LOC' ? path.split('::').map(part => part.trim()).join(' :: ') : portraitKey(entry.label) };
    }
    if (sourceKind === 'scene') {
        const label = normalizeLocationPath(sourceKey);
        if (!label) invalid('The visual scene location is unavailable.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
        return { ...campaign, label, content: '', category: 'LOC', field: 'customLocationImages', key: label };
    }
    const actors = memoActors(campaign.tracker.value);
    if (sourceKind === 'player') {
        const card = campaign.tracker.value.playerCharacter;
        const memo = actors.find(actor => actor.tag === 'CHARACTER');
        const label = String(card?.name || memo?.label || '').trim();
        if (!label) invalid('The campaign has no committed player identity.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
        return { ...campaign, label, content: String(card?.bio || memo?.content || ''), category: 'PLAYER', field: 'customPortraits', key: portraitKey(label) };
    }
    if (sourceKind === 'memo') {
        const binding = validateMemoActorBindings(campaign.tracker.value.memoActorBindings || {})[sourceKey];
        const matches = binding ? actors.filter(actor => actor.tag !== 'CHARACTER' && actorName(actor.label) === actorName(binding.label)) : [];
        if (!matches.length) invalid('The memo actor is no longer present in the committed roster.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
        return { ...campaign, label: matches[0].label, content: [...new Set(matches.map(actor => `[${actor.tag}]\n${actor.content}`))].join('\n\n'),
            category: 'ACTOR', actorId: sourceKey, field: 'customPortraits', key: portraitKey(matches[0].label) };
    }
    invalid('Unsupported visual source.');
}

/** Read-only preflight. A later writer must resolve again inside its owning transaction. */
export function inspectVisualSelector(database, chatId, selector, { allocateMissingActor = false } = {}) {
    if (!selector || typeof selector !== 'object' || Array.isArray(selector)
        || !['character', 'npc', 'location', 'player', 'actor'].includes(selector.kind)
        || Object.keys(selector).some(key => !['kind', 'entryId', 'label', 'actorId'].includes(key))
        || (selector.kind === 'actor' ? !uuid.test(selector.actorId || '') || selector.label !== undefined || selector.entryId !== undefined : selector.actorId !== undefined)
        || (selector.kind === 'player' && (selector.label !== undefined || selector.entryId !== undefined))
        || (selector.label !== undefined && (typeof selector.label !== 'string' || !selector.label.trim() || selector.label.length > 500))
        || (selector.entryId !== undefined && (typeof selector.entryId !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(selector.entryId)))) invalid('A bounded visual selector is required.');
    const campaign = visualCampaign(database, chatId);
    if (selector.kind === 'actor') return { sourceKind: 'memo', sourceKey: selector.actorId,
        source: inspectSource(database, chatId, 'memo', selector.actorId) };
    let sourceKind, sourceKey;
    const entries = selector.entryId ? [scopedEntry(database, campaign.scopeId, selector.entryId)].filter(Boolean)
        : database.prepare(`SELECT e.id, e.public_id, e.label, e.parent_id, e.category FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
            WHERE s.scope_id = ? AND e.category IN ('NPC', 'LOC')`).all(campaign.scopeId).filter(entry => normalized(entry.label) === normalized(selector.label)
                || (entry.category === 'LOC' && normalized(buildLocationPath(database, entry)) === normalized(selector.label))
                || (selector.kind === 'character' && entry.category === 'NPC' && actorLabel(entry.label) === actorLabel(selector.label)));
    const wantedCategory = selector.kind === 'location' ? 'LOC' : 'NPC';
    let candidates = entries.filter(entry => entry.category === wantedCategory);
    if (!selector.entryId && !candidates.length && selector.label) {
        candidates = database.prepare(`SELECT DISTINCT e.public_id, e.label, e.category FROM entries e
            JOIN scope_books s ON s.lorebook_id = e.lorebook_id JOIN entry_keywords k ON k.entry_id = e.id
            WHERE s.scope_id = ? AND e.category = ? AND k.kind = 0 AND k.normalized_value = ?`)
            .all(campaign.scopeId, wantedCategory, normalized(selector.label));
    }
    if (selector.entryId && candidates.length !== 1) invalid('The selected lore subject is unavailable.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
    const actors = memoActors(campaign.tracker.value);
    const playerNames = [campaign.tracker.value.playerCharacter?.name, ...actors.filter(actor => actor.tag === 'CHARACTER').map(actor => actor.label)].filter(Boolean);
    const isPlayer = selector.kind === 'player' || (selector.kind === 'character' && !selector.entryId
        && playerNames.some(name => actorLabel(name) === actorLabel(selector.label)));
    if (isPlayer && candidates.length && selector.kind !== 'player') invalid('The player and an NPC share this name. Select an explicit identity.', 'VISUAL_SUBJECT_AMBIGUOUS', 409);
    if (selector.kind === 'character' && !selector.entryId && candidates.length
        && Object.values(validateMemoActorBindings(campaign.tracker.value.memoActorBindings || {}))
            .some(binding => actorName(binding.label) === actorName(selector.label))) invalid('A memo actor and an NPC share this name. Select an explicit identity.', 'VISUAL_SUBJECT_AMBIGUOUS', 409);
    if (candidates.length > 1) invalid('Several scoped lore entries share this label. Select a compact ID.', 'VISUAL_SUBJECT_AMBIGUOUS', 409);
    if (isPlayer) { sourceKind = 'player'; sourceKey = 'player'; }
    else if (candidates.length) { sourceKind = 'lore'; sourceKey = candidates[0].public_id; }
    else if (selector.kind === 'location' && !selector.entryId && selector.label) {
        const existingSceneKey = findExistingSceneSubjectKey(database, chatId, selector.label);
        const scenePath = existingSceneKey || normalizeLocationPath(selector.label);
        if (existingSceneKey || (scenePath && hasCommittedSceneLocation(database, chatId, campaign.tracker.value, scenePath))) {
            sourceKind = 'scene';
            sourceKey = scenePath;
        } else {
            invalid('No committed visual subject matches this selector.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
        }
    } else if (selector.kind === 'character' && actors.some(actor => actorLabel(actor.label) === actorLabel(selector.label))) {
        const matches = actors.filter(actor => actorLabel(actor.label) === actorLabel(selector.label));
        if (new Set(matches.map(actor => normalized(actor.label))).size > 1) invalid('Several roster actors share this display label. Select an explicit identity.', 'VISUAL_SUBJECT_AMBIGUOUS', 409);
        const bindingsMap = validateMemoActorBindings(campaign.tracker.value.memoActorBindings || {});
        const bindings = Object.entries(bindingsMap)
            .filter(([, binding]) => actorName(binding.label) === actorName(matches[0].label));
        if (bindings.length === 1) {
            sourceKind = 'memo';
            sourceKey = bindings[0][0];
        } else if (bindings.length === 0 && allocateMissingActor) {
            const allocatedId = crypto.randomUUID();
            const nextBindings = validateMemoActorBindings({ ...bindingsMap, [allocatedId]: { label: matches[0].label } });
            const nextTracker = { ...campaign.tracker.value, memoActorBindings: nextBindings };
            const payload = JSON.stringify(nextTracker);
            const digest = crypto.createHash('sha256').update(payload).digest('hex');
            database.prepare(`UPDATE multihog_components SET payload = ?, checksum = ?, revision = revision + 1, updated_at = ?
                WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`)
                .run(payload, digest, Date.now(), chatId);
            sourceKind = 'memo';
            sourceKey = allocatedId;
        } else {
            invalid('Save this roster before assigning its actor identity.', 'MEMO_ACTOR_IDENTITY_REQUIRED', 409);
        }
    } else invalid('No committed visual subject matches this selector.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
    const source = inspectSource(database, chatId, sourceKind, sourceKey);
    return { sourceKind, sourceKey, source };
}

/** Names/aliases are lookup inputs only. Every subsequent request targets the persisted UUID. */
export function registerVisualSubject(database, chatId, selector) {
    const { sourceKind, sourceKey, source } = inspectVisualSelector(database, chatId, selector, { allocateMissingActor: true });
    let row = database.prepare('SELECT id FROM multihog_visual_subjects WHERE chat_id = ? AND source_kind = ? AND source_key = ?').get(chatId, sourceKind, sourceKey);
    if (!row) {
        row = { id: crypto.randomUUID() };
        database.prepare('INSERT INTO multihog_visual_subjects(id, chat_id, source_kind, source_key, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(row.id, chatId, sourceKind, sourceKey, Date.now());
    }
    return publicSubject(row.id, sourceKind, sourceKey, source);
}

function publicSubject(id, kind, sourceKey, source) {
    if (['__proto__', 'prototype', 'constructor'].includes(source.key)) invalid('The visual display key is reserved. Rename this subject before generating art.');
    return { id, kind, label: source.label, category: source.category, field: source.field, key: source.key,
        ...(source.actorId ? { actorId: source.actorId } : {}),
        scopeId: source.scopeId, trackerRevision: source.tracker.revision, campaignRevision: source.configuration.revision,
        ...(source.entryId ? { entryId: source.entryId, entryRevision: source.entryRevision, bookRevision: source.bookRevision } : {}),
        checksum: checksum({ kind, sourceKey, category: source.category, content: source.content }) };
}

export function readVisualSubject(database, chatId, subjectId) {
    if (!uuid.test(subjectId || '')) invalid('An immutable visual subject UUID is required.');
    const row = database.prepare('SELECT * FROM multihog_visual_subjects WHERE id = ? AND chat_id = ?').get(subjectId, chatId);
    if (!row) invalid('The visual subject does not belong to this campaign.', 'VISUAL_SUBJECT_UNAVAILABLE', 404);
    const source = inspectSource(database, chatId, row.source_kind, row.source_key);
    return { ...publicSubject(row.id, row.source_kind, row.source_key, source), content: source.content, components: source.components };
}

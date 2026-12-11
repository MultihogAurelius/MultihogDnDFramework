import { MultihogStateError } from './errors.js';
import { inspectVisualSelector, readVisualSubject, visualCampaign } from './visual-subjects.js';
import { actorName, memoActors } from './memo-actors.js';
import { credentialConfigPaths } from '../../public/scripts/multihog/configuration-policy.js';
import { decodeImageImport } from './managed-media.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const own = (value, key) => Object.hasOwn(value, key);
const invalid = (message, code = 'INVALID_VISUAL_REFERENCE', status = 400) => {
    throw new MultihogStateError(message, code, status);
};

function validateReference(reference) {
    if (typeof reference !== 'string' || !reference || reference.length > 12 * 1024 * 1024
        || !/^(?:data:image\/|https?:\/\/|\/?user\/images\/|\/api\/multihog\/images\/media\/)/.test(reference)) {
        invalid('An image reference is required.');
    }
    if (reference.startsWith('data:image/')) decodeImageImport(reference);
    if (credentialConfigPaths({ url: reference }).length) invalid('Image references cannot contain credentials.', 'SECRET_VALUE_REJECTED');
}

/** UUID-keyed payload; source availability does not decide whether retained bytes exist. */
export function validateVisualReferences(database, chatId, references, { allowDeleted = false } = {}) {
    if (!references || typeof references !== 'object' || Array.isArray(references)) invalid('A visual reference object is required.');
    const chat = database.prepare('SELECT deleted_at FROM chats WHERE id = ?').get(chatId);
    if (!chat || (!allowDeleted && chat.deleted_at !== null)) invalid('The visual campaign is unavailable.', 'CHAT_NOT_FOUND', 404);
    const subject = database.prepare('SELECT 1 FROM multihog_visual_subjects WHERE id = ? AND chat_id = ?');
    for (const [id, reference] of Object.entries(references)) {
        if (!uuid.test(id) || !subject.get(id, chatId)) invalid('A reference must belong to an immutable subject in this campaign.', 'VISUAL_SUBJECT_UNAVAILABLE', 409);
        validateReference(reference);
    }
    return references;
}

export function visualReferenceBase(references, subjectId) {
    if (!references || typeof references !== 'object' || Array.isArray(references)
        || !uuid.test(subjectId || '')) invalid('An immutable visual reference map and subject UUID are required.');
    return { present: own(references, subjectId), value: references[subjectId] ?? null };
}

/** Caller owns the recovery transaction and media externalization. No label-keyed write exists. */
export function applyVisualReference(database, chatId, references, target, reference) {
    if (!database.isTransaction) throw new TypeError('Visual reference writes require an owning transaction.');
    validateVisualReferences(database, chatId, references);
    if (!target || Object.keys(target).some(key => !['subjectId', 'subjectChecksum'].includes(key))
        || !/^[a-f0-9]{64}$/.test(target.subjectChecksum || '')) invalid('An inspected immutable visual subject is required.');
    const subject = readVisualSubject(database, chatId, target.subjectId);
    if (subject.checksum !== target.subjectChecksum) invalid('The committed visual source changed.', 'VISUAL_SUBJECT_CONFLICT', 409);
    const result = { ...references };
    if (reference === null) delete result[subject.id];
    else { validateReference(reference); result[subject.id] = reference; }
    return result;
}

const portraitName = label => actorName(String(label || '').trim().replace(/(?:\s+\([^()]*\))+$/, ''));

function projectMemoPortraitsForNpcCards(database, chatId, byActorId, byEntryId) {
    if (!Object.keys(byActorId).length) return;
    const { scopeId, tracker } = visualCampaign(database, chatId);
    const actorsByName = new Map();
    for (const [actorId, { label }] of Object.entries(tracker.value.memoActorBindings || {})) {
        const name = portraitName(label);
        actorsByName.set(name, actorsByName.has(name) ? null : byActorId[actorId]);
    }
    for (const label of [tracker.value.playerCharacter?.name,
        ...memoActors(tracker.value).filter(actor => actor.tag === 'CHARACTER').map(actor => actor.label)]) {
        actorsByName.delete(portraitName(label));
    }
    const entriesByName = new Map();
    const entries = database.prepare(`SELECT DISTINCT e.public_id, e.label FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? AND e.category = 'NPC'`).all(scopeId);
    for (const entry of entries) {
        const name = portraitName(entry.label);
        entriesByName.set(name, entriesByName.has(name) ? null : entry);
    }
    for (const [name, entry] of entriesByName) {
        const actor = actorsByName.get(name);
        if (name && entry && actor && !byEntryId[entry.public_id]) {
            byEntryId[entry.public_id] = { ...actor, category: 'NPC', entryId: entry.public_id, label: entry.label };
        }
    }
}

/** Labels are generated presentation only. Duplicate labels never choose an arbitrary image. */
export function projectVisualReferences(database, chatId, references) {
    validateVisualReferences(database, chatId, references);
    const bySubjectId = {}, byEntryId = {}, byActorId = {}, customPortraits = {}, customLocationImages = {};
    const unavailableSubjects = [], ambiguousLabels = [], groups = new Map();
    for (const [subjectId, reference] of Object.entries(references)) {
        bySubjectId[subjectId] = { subjectId, reference, available: false };
        let subject;
        try { subject = readVisualSubject(database, chatId, subjectId); }
        catch (error) {
            if (error.code !== 'VISUAL_SUBJECT_UNAVAILABLE') throw error;
            unavailableSubjects.push(subjectId);
            continue;
        }
        const record = { subjectId, reference, available: true, label: subject.label, category: subject.category,
            ...(subject.entryId ? { entryId: subject.entryId } : {}),
            ...(subject.actorId ? { actorId: subject.actorId } : {}) };
        bySubjectId[subjectId] = record;
        if (subject.entryId) byEntryId[subject.entryId] = record;
        if (subject.actorId) byActorId[subject.actorId] = record;
        const groupKey = `${subject.field}\u0000${subject.key.normalize('NFKC').toLocaleLowerCase()}`;
        const group = groups.get(groupKey) || { field: subject.field, key: subject.key, records: [] };
        // Unpictured peers still make a label ambiguous. A name view must not lend
        // this subject's image to another scoped entity that has no image yet.
        try {
            const source = inspectVisualSelector(database, chatId, {
                kind: subject.field === 'customLocationImages' ? 'location' : 'character', label: subject.label,
            });
            if (source.sourceKind !== subject.kind || (subject.entryId && source.sourceKey !== subject.entryId)) group.ambiguous = true;
        } catch (error) {
            if (error.code !== 'VISUAL_SUBJECT_AMBIGUOUS') throw error;
            group.ambiguous = true;
        }
        group.records.push(record);
        groups.set(groupKey, group);
    }
    for (const group of groups.values()) {
        if (group.ambiguous || group.records.length > 1) {
            ambiguousLabels.push({ field: group.field, label: group.key, subjectIds: group.records.map(record => record.subjectId) });
        } else {
            const map = group.field === 'customLocationImages' ? customLocationImages : customPortraits;
            map[group.key] = group.records[0].reference;
        }
    }
    projectMemoPortraitsForNpcCards(database, chatId, byActorId, byEntryId);
    return { bySubjectId, byEntryId, byActorId, customPortraits, customLocationImages, unavailableSubjects, ambiguousLabels };
}

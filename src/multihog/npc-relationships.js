import { MultihogStateError } from './errors.js';
import { getNpcRelationshipMax } from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';

const invalid = message => { throw new MultihogStateError(message, 'INVALID_NPC_RELATIONSHIP', 400); };
export const RELATIONSHIP_INSPECTION_FIELDS = Object.freeze(['chatId', 'chatRevision', 'entryId', 'entryRevision',
    'scopeId', 'scopeRevision', 'campaignRevision', 'trackerRevision', 'max']);

/** Resolve the exact scoped NPC without reading its body or relying on a mutable label. */
export function inspectNpcRelationship(repository, chatId, entryId) {
    if (typeof entryId !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(entryId)) invalid('A compact NPC ID is required.');
    const campaign = repository.getComponent('campaign', chatId, 'campaign-config');
    const scopeId = campaign.value.lorebookScopeId || chatId;
    const entry = repository.database.prepare(`SELECT e.public_id, e.revision FROM entries e JOIN scope_books s ON s.lorebook_id=e.lorebook_id
        WHERE s.scope_id=? AND e.public_id=? AND e.category='NPC'`).get(scopeId, entryId);
    if (!entry) throw new MultihogStateError('The NPC is not in this campaign.', 'NPC_ENTRY_UNAVAILABLE', 404);
    const chat = repository.database.prepare('SELECT revision FROM chats WHERE id=? AND deleted_at IS NULL').get(chatId);
    if (!chat) throw new MultihogStateError('The loaded chat is unavailable.', 'CHAT_NOT_FOUND', 404);
    const tracker = repository.getComponent('campaign', chatId, 'tracker');
    const global = repository.getComponent('global', 'current', 'global-config');
    const max = getNpcRelationshipMax({ npcRelationshipMax: tracker.value.npcRelationshipMax,
        npcRelationshipMaxDefault: global.value.npcRelationshipMaxDefault });
    const inspection = { chatId, chatRevision: Number(chat.revision), entryId, entryRevision: Number(entry.revision), scopeId,
        scopeRevision: Number(repository.database.prepare('SELECT revision FROM scope_state WHERE scope_id=?').get(scopeId)?.revision || 0),
        campaignRevision: campaign.revision, trackerRevision: tracker.revision, max };
    return { inspection, relationship: { friendship: tracker.value.npcRelationshipValues?.[entryId]?.friendship ?? 0,
        affection: tracker.value.npcRelationshipValues?.[entryId]?.affection ?? 0 }, log: tracker.value.npcRelationshipLog?.[entryId] || [] };
}

export function validateNpcRelationshipRequest(inspection, operation) {
    if (!inspection || Object.keys(inspection).length !== RELATIONSHIP_INSPECTION_FIELDS.length
        || RELATIONSHIP_INSPECTION_FIELDS.some(key => !Object.hasOwn(inspection, key))
        || !['chatId', 'entryId', 'scopeId'].every(key => typeof inspection[key] === 'string' && inspection[key].length > 0)
        || !['chatRevision', 'entryRevision', 'scopeRevision', 'campaignRevision', 'trackerRevision', 'max']
            .every(key => Number.isSafeInteger(inspection[key]) && inspection[key] >= 0)) invalid('An inspected revision set is required.');
    if (!operation || !['set', 'clear-log'].includes(operation.type)
        || Object.keys(operation).some(key => !(operation.type === 'set' ? ['type', 'field', 'value'] : ['type']).includes(key))) invalid('Choose one owning relationship operation.');
    if (operation.type === 'set' && (!['friendship', 'affection'].includes(operation.field)
        || !Number.isSafeInteger(operation.value) || Math.abs(operation.value) > inspection.max)) invalid('Relationship values must be integers within the inspected scale.');
}

export function npcRelationshipOperations(current, operation, now) {
    const id = current.inspection.entryId;
    if (operation.type === 'clear-log') return [{ type: 'delete', path: `npcRelationshipLog.${id}` }];
    const previous = current.relationship[operation.field], value = operation.value;
    // A bounded manual audit record is committed with the value, never as a second save.
    const log = value === previous ? current.log.slice(0, 100) : [{ timestamp: now, field: operation.field,
        delta: value - previous, newValue: value, source: 'manual' }, ...current.log].slice(0, 100);
    return [{ type: 'set', path: `npcRelationshipValues.${id}.${operation.field}`, value },
        { type: 'set', path: `npcRelationshipLog.${id}`, value: log }];
}

import crypto from 'node:crypto';
import { createLibraryRecord, uniqueLibraryNpcName } from '../../public/scripts/extensions/multihog/npc-library-lib.js';
import { MultihogStateError } from './errors.js';

const invalid = message => { throw new MultihogStateError(message, 'INVALID_NPC_LIBRARY_OPERATION', 400); };

/** Apply bounded record intents to detached authoritative catalog state. */
export function prepareNpcLibraryOperations(current, operations) {
    if (!Array.isArray(operations) || !operations.length || operations.length > 128) invalid('One to 128 library operations are required.');
    const value = { npcLibrary: structuredClone(current.npcLibrary || []) };
    const affectedIds = [];
    for (const operation of operations) {
        if (!operation || !['create', 'update', 'delete'].includes(operation.op)) invalid('A create, update or delete operation is required.');
        const allowed = operation.op === 'delete' ? ['op', 'id'] : ['op', 'id', 'name', 'content', 'keys', 'portraitSrc', 'notes', 'uniqueName'];
        if (Object.keys(operation).some(key => !allowed.includes(key))) invalid('Unexpected library operation fields.');
        const index = value.npcLibrary.findIndex(record => record.id === operation.id);
        if (operation.op !== 'create' && (typeof operation.id !== 'string' || index < 0)) {
            throw new MultihogStateError('The inspected library record no longer exists.', 'NPC_LIBRARY_NOT_FOUND', 404);
        }
        if (operation.op === 'delete') { value.npcLibrary.splice(index, 1); affectedIds.push(operation.id); continue; }
        if (operation.op === 'create' && operation.id !== undefined) invalid('New library identities are allocated by the server.');
        if (typeof operation.name !== 'string' || !operation.name.trim() || operation.name.length > 500
            || typeof operation.content !== 'string' || operation.content.length > 128_000
            || (operation.notes !== undefined && (typeof operation.notes !== 'string' || operation.notes.length > 16_000))
            || !Array.isArray(operation.keys) || operation.keys.length > 64
            || operation.keys.some(key => typeof key !== 'string' || key.length > 500)
            || (operation.uniqueName !== undefined && (operation.op !== 'create' || typeof operation.uniqueName !== 'boolean'))
            || (operation.portraitSrc !== undefined && (typeof operation.portraitSrc !== 'string' || operation.portraitSrc.length > 12 * 1024 * 1024))) {
            invalid('Library fields must be bounded strings and keywords.');
        }
        const existing = index < 0 ? null : value.npcLibrary[index];
        const name = operation.uniqueName ? uniqueLibraryNpcName(operation.name, value) : operation.name.trim();
        if (value.npcLibrary.some(record => record.id !== existing?.id && record.name.toLowerCase() === name.toLowerCase())) {
            throw new MultihogStateError('A library record already has this name. Select its immutable ID to update it.', 'NPC_LIBRARY_NAME_CONFLICT', 409);
        }
        const portraitPath = operation.portraitSrc === undefined ? existing?.portraitPath || '' : operation.portraitSrc;
        if (portraitPath && !/^(?:data:image\/|\/api\/multihog\/images\/media\/)/.test(portraitPath)) invalid('Import portrait bytes or an existing managed media reference.');
        const record = { ...existing, ...createLibraryRecord({ ...operation, name, notes: operation.notes ?? existing?.notes,
            id: existing?.id || crypto.randomUUID(), portraitPath, createdAt: existing?.createdAt }) };
        if (existing) value.npcLibrary[index] = record; else value.npcLibrary.push(record);
        affectedIds.push(record.id);
    }
    return { value, affectedIds };
}

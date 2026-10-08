import { clampRelationshipValue, getNpcRelationshipMax }
    from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';
import { MultihogStateError } from './errors.js';

const invalid = () => { throw new MultihogStateError('Initial relationships require an enabled relationship system and a newly recorded NPC reference.',
    'LOREBOOK_AGENT_INVALID_ACTION', 502); };

/** $record:N is local to this commit only; it is never an entity identity or a persisted key. */
export function prepareInitialNpcRelationships(args, settings, now = Date.now()) {
    const initial = new Map();
    for (const item of args.rel || []) {
        if (!settings.npcRelationshipBars || !/^\$record:(0|[1-9]\d*)$/.test(item.id)
            || !['friendship', 'affection'].includes(item.field) || !Number.isSafeInteger(item.delta)
            || Math.abs(item.delta) > 10000) invalid();
        const index = Number(item.id.slice(8));
        if (String(args.record?.[index]?.category || '').toUpperCase() !== 'NPC') invalid();
        if (!initial.has(index)) initial.set(index, { values: { friendship: 0, affection: 0 }, logs: [], fields: new Set() });
        const entry = initial.get(index);
        if (entry.fields.has(item.field)) invalid();
        entry.fields.add(item.field);
        entry.values[item.field] = clampRelationshipValue(item.delta, getNpcRelationshipMax(settings));
        entry.logs.push({ timestamp: now, field: item.field, delta: item.delta, newValue: entry.values[item.field], source: 'lorebook_initial' });
    }
    return {
        initializedCount: initial.size,
        operations: [...initial].flatMap(([index, entry]) => [
            { type: 'set', path: `npcRelationshipValues.$created:${index}`, value: entry.values },
            { type: 'set', path: `npcRelationshipLog.$created:${index}`, value: entry.logs },
        ]),
    };
}

/** Resolve private create references after lore insertion, before revisioned component writes/effects. */
export function resolveCreatedRelationshipWrites(writes, loreResult, kind) {
    const created = new Map((loreResult?.created || []).map(item => [Number(item.operationIndex), item.id]));
    return writes.map(write => !Array.isArray(write?.operations) ? write : ({ ...write, operations: write.operations.map(operation => {
        const parts = String(operation.path || '').split('.');
        if (!parts.some(part => part.startsWith('$created:'))) return operation;
        if (kind !== 'lorebook-agent' || write.component !== 'tracker' || operation.type !== 'set'
            || parts.length !== 2 || !['npcRelationshipValues', 'npcRelationshipLog'].includes(parts[0])
            || !/^\$created:(0|[1-9]\d*)$/.test(parts[1])) invalid();
        const id = created.get(Number(parts[1].slice(9)));
        if (!id || !/^NPC:[1-9]\d*$/.test(id)) invalid();
        return { ...operation, path: `${parts[0]}.${id}` };
    }) }));
}

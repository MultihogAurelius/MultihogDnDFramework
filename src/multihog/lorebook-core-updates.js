import { DEFAULT_NPC_SECTIONS, DEFAULT_PC_SECTIONS } from '../../public/scripts/extensions/multihog/src/state/schema-sections.js';
import { getEligibleCoreFieldNames, patchLabeledSection }
    from '../../public/scripts/extensions/multihog/src/state/router-utils.js';
import { MultihogStateError } from './errors.js';

export function eligibleLorebookCoreFields(settings, manual) {
    return getEligibleCoreFieldNames(settings.npcCoreSections?.length ? settings.npcCoreSections : DEFAULT_NPC_SECTIONS, manual);
}

const invalid = message => { throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502); };

function validateFieldValue(content, existingFields, settings) {
    const headers = new Set([
        ...DEFAULT_NPC_SECTIONS.map(section => section?.name),
        ...DEFAULT_PC_SECTIONS.map(section => section?.name),
        ...(settings.npcCoreSections || []).map(section => section?.name),
        ...(Array.isArray(existingFields) ? existingFields.map(item => item?.key) : []),
    ].filter(name => typeof name === 'string' && name));
    if (!Array.isArray(existingFields)) {
        for (const line of String(existingFields || '').split('\n')) {
            const header = line.trim().match(/^([A-Z][A-Za-z0-9 \/&]+?)\s*:/);
            if (header) headers.add(header[1].trim());
        }
    }
    const pattern = [...headers].map(header => header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    if (pattern && new RegExp(`\\b(?:${pattern})\\s*:`, 'i').test(content)) {
        invalid('A core-field update must contain only its new value, not other labeled identity fields.');
    }
}

/**
 * Prepare parameterized field updates (`setFields`) against `entry_fields` for
 * NPC entries, while keeping the State Tracker's PC card on `patchLabeledSection`.
 */
export function prepareLorebookCoreUpdates({ lore, catalog, args, settings, operations, tracker, manual }) {
    const fields = eligibleLorebookCoreFields(settings, manual);
    const updates = [
        ...(args.appearance || []).map(item => ({ ...item, field: 'Body', pcAllowed: true })),
        ...(args.equipment || []).map(item => ({ ...item, field: 'Worn Equipment', pcAllowed: true })),
        ...(args.core || []).map(item => ({ ...item, pcAllowed: false })),
    ];
    const removed = new Set(operations.flatMap(op => op.op === 'delete' ? [op.id]
        : op.op === 'consolidate' ? op.targetIds || [] : []));
    const patchById = new Map();
    const fieldsById = new Map();
    const affected = new Set();
    let pcBio = tracker.value.playerCharacter?.bio || '';
    let pcChanged = false;
    for (const item of updates) {
        if (!item.content.trim() || /\[\/?(?:CORE|MAP)\]/i.test(item.content)) {
            invalid('Core-field content must be nonempty field text, not a CORE or MAP block.');
        }
        if (item.id === 'PC') {
            if (!item.pcAllowed || !tracker.value.playerCharacter
                || typeof tracker.value.playerCharacter !== 'object' || Array.isArray(tracker.value.playerCharacter)) {
                invalid('The linked PC supports only explicit Body and Worn Equipment updates.');
            }
            validateFieldValue(item.content, pcBio, settings);
            const patched = patchLabeledSection(pcBio, item.field, item.content, { isPc: true });
            if (!patched.ok) invalid(`Could not patch the PC card: ${patched.error}`);
            pcBio = patched.text;
            pcChanged = true;
            affected.add('PC');
            continue;
        }
        const entry = catalog.find(row => row.id === item.id && String(row.category).toUpperCase() === 'NPC');
        if (!entry || removed.has(item.id)) invalid('Core updates require a surviving NPC compact ID in this campaign.');
        if (!item.pcAllowed) {
            const canonical = fields.find(field => field.toLowerCase() === item.field.trim().toLowerCase());
            if (!canonical) invalid('This core field is not eligible for the current pass.');
            item.field = canonical;
        }
        if (!fieldsById.has(item.id)) {
            fieldsById.set(item.id, lore.readEntries([item.id])[0]?.fields || []);
        }
        const existingFields = fieldsById.get(item.id);
        validateFieldValue(item.content, existingFields, settings);
        const patch = patchById.get(item.id) || {};
        patch[item.field] = item.content.trim();
        patchById.set(item.id, patch);
        affected.add(item.id);
    }
    return {
        loreOperations: [...patchById].map(([id, patch]) => ({ op: 'setFields', id, patch })),
        trackerOperations: pcChanged ? [{ type: 'set', path: 'playerCharacter.bio', value: pcBio }] : [],
        affectedCoreIds: [...affected],
    };
}

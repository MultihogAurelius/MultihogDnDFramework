import { DEFAULT_NPC_SECTIONS, DEFAULT_PC_SECTIONS } from '../../public/scripts/extensions/multihog/src/state/schema-sections.js';
import { getEligibleCoreFieldNames, patchLabeledSection }
    from '../../public/scripts/extensions/multihog/src/state/router-utils.js';
import { MultihogStateError } from './errors.js';

export function eligibleLorebookCoreFields(settings, manual) {
    return getEligibleCoreFieldNames(settings.npcCoreSections?.length ? settings.npcCoreSections : DEFAULT_NPC_SECTIONS, manual);
}

const invalid = message => { throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502); };

function validateFieldValue(content, original, settings) {
    const headers = new Set([...DEFAULT_NPC_SECTIONS, ...DEFAULT_PC_SECTIONS, ...(settings.npcCoreSections || [])]
        .map(section => section?.name).filter(name => typeof name === 'string' && name));
    for (const line of original.split('\n')) {
        const header = line.trim().match(/^([A-Z][A-Za-z0-9 \/&]+?)\s*:/);
        if (header) headers.add(header[1].trim());
    }
    const pattern = [...headers].map(header => header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    if (pattern && new RegExp(`\\b(?:${pattern})\\s*:`, 'i').test(content)) {
        invalid('A core-field update must contain only its new value, not other labeled identity fields.');
    }
}

/** Prepare only explicit fields against the inspected campaign. No persistence or name-based identity. */
export function prepareLorebookCoreUpdates({ lore, catalog, args, settings, operations, tracker, manual }) {
    const fields = eligibleLorebookCoreFields(settings, manual);
    const updates = [
        ...(args.appearance || []).map(item => ({ ...item, field: 'Body', pcAllowed: true })),
        ...(args.equipment || []).map(item => ({ ...item, field: 'Worn Equipment', pcAllowed: true })),
        ...(args.core || []).map(item => ({ ...item, pcAllowed: false })),
    ];
    const removed = new Set(operations.flatMap(op => op.op === 'delete' ? [op.id]
        : op.op === 'consolidate' ? op.targetIds || [] : []));
    const contents = new Map();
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
        if (!contents.has(item.id)) {
            let content = String(lore.readEntries([item.id])[0]?.entry.content || '');
            for (const operation of operations) {
                if (operation.id === item.id && operation.op === 'replace') content = operation.content;
                if (operation.survivorId === item.id && operation.op === 'consolidate') content = operation.content;
                if (operation.id === item.id && operation.op === 'append') {
                    const addition = operation.content.trim();
                    content = content.trimEnd();
                    if (addition && !content.includes(addition)) content = content ? `${content}\n${addition}` : addition;
                }
            }
            contents.set(item.id, content);
        }
        const content = contents.get(item.id);
        const core = content.match(/\[CORE\]([\s\S]*?)\[\/CORE\]/i);
        if (!core || (content.match(/\[CORE\]/gi) || []).length !== 1) invalid('An NPC core update requires exactly one CORE block.');
        validateFieldValue(item.content, core[1], settings);
        const patched = patchLabeledSection(core[1], item.field, item.content, {
            extraHeaders: (settings.npcCoreSections?.length ? settings.npcCoreSections : DEFAULT_NPC_SECTIONS).map(section => section.name),
        });
        if (!patched.ok) invalid(`Could not patch the NPC core field: ${patched.error}`);
        contents.set(item.id, content.replace(core[0], () => `[CORE]${patched.text}[/CORE]`));
        affected.add(item.id);
    }
    return {
        loreOperations: [...contents].map(([id, content]) => ({ op: 'replace', id, content })),
        trackerOperations: pcChanged ? [{ type: 'set', path: 'playerCharacter.bio', value: pcBio }] : [],
        affectedCoreIds: [...affected],
    };
}

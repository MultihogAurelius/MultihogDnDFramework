import { protectCoreBlock } from '../../public/scripts/extensions/multihog/src/state/lorebook-protected-content.js';
import { MultihogStateError } from './errors.js';

const invalid = message => { throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502); };
const protectedTag = /\[\/?(?:CORE|MAP)\]/i;

/** Generic lore tools own narrative, never objective map state or replacement identities. */
export function validateLorebookRecord(content) {
    if (/\[\/?MAP\]/i.test(content)) invalid('Only the map service can create objective MAP data.');
    const cores = String(content).match(/\[CORE\][\s\S]*?\[\/CORE\]/gi) || [];
    if (cores.length > 1 || protectedTag.test(String(content).replace(/\[CORE\][\s\S]*?\[\/CORE\]/gi, ''))) {
        invalid('A new lore entry may contain at most one complete CORE block.');
    }
    return content;
}

export function validateLorebookAppend(content) {
    if (protectedTag.test(content)) invalid('Append accepts narrative only; use explicit core-field or map tools.');
    return content;
}

export function prepareLorebookRewrite(original, content) {
    for (const tag of ['CORE', 'MAP']) {
        const block = new RegExp(`\\[${tag}\\][\\s\\S]*?\\[\\/${tag}\\]`, 'gi');
        const marker = new RegExp(`\\[\\/?${tag}\\]`, 'i');
        const originals = String(original).match(block) || [];
        if (marker.test(String(original).replace(block, '')) || marker.test(String(content).replace(block, ''))) {
            invalid(`A malformed ${tag} block cannot be rewritten by a generic lore tool.`);
        }
        if (!originals.length && marker.test(content)) invalid(`Generic rewrite cannot introduce a new ${tag} block.`);
    }
    return protectCoreBlock(original, content);
}

/** Consolidation must not erase another service's map or a different protected identity. */
export function validateLorebookConsolidation(survivor, targets) {
    const cores = String(survivor).match(/\[CORE\][\s\S]*?\[\/CORE\]/gi) || [];
    for (const target of targets) {
        if (/\[\/?MAP\]/i.test(target)) invalid('Consolidation cannot remove a mapped entry.');
        prepareLorebookRewrite(target, target);
        const targetCores = String(target).match(/\[CORE\][\s\S]*?\[\/CORE\]/gi) || [];
        if (targetCores.some(core => !cores.includes(core))) invalid('Consolidation cannot discard a different protected identity block.');
    }
}

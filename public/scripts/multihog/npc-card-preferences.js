import { DEFAULT_MODULES } from '../extensions/multihog/src/state/default-modules.js';
import { buildNpcInstruction, buildLocInstruction, buildFacInstruction, upgradeNpcCreationGuidance } from '../extensions/multihog/src/state/module-instructions.js';

export const NPC_CARD_DEFAULTS = Object.freeze({ npcMajorWords: 225, npcMinorWords: 135, npcAddAsIsMode: 'ai_review',
    ignoreNpcImportLimits: true, npcRelationshipToast: true, npcPortraits: true, npcRelationshipBars: false,
    npcRelationshipMaxDefault: 150, npcRelationshipMax: 150 });
export const NPC_CARD_FIELDS = Object.freeze(Object.keys(NPC_CARD_DEFAULTS));
export const NPC_CARD_CONTROLS = Object.freeze([
    ['rpg_tracker_npc_major_words', 'npcMajorWords', 'number', 1, 5000, 225],
    ['rpg_tracker_npc_minor_words', 'npcMinorWords', 'number', 1, 5000, 135],
    ['rpg_tracker_npc_rel_bars', 'npcRelationshipBars', 'checkbox'],
    ['rpg_sysprompt_mod_npc_rel_bars', 'npcRelationshipBars', 'checkbox'],
    ['rpg_tracker_npc_rel_toast', 'npcRelationshipToast', 'checkbox'],
    ['rpg_tracker_ignore_npc_limits', 'ignoreNpcImportLimits', 'checkbox'],
    ['rpg_tracker_npc_rel_max_default', 'npcRelationshipMaxDefault', 'number', 10, 10000, 150],
    ['input[name="rpg_npc_add_as_is_mode_main"][value="literal"]', 'npcAddAsIsMode', 'choice-radio', 'literal'],
    ['input[name="rpg_npc_add_as_is_mode_main"][value="ai_review"]', 'npcAddAsIsMode', 'choice-radio', 'ai_review'],
]);
export function validNpcCardValue(key, value) {
    if (!NPC_CARD_FIELDS.includes(key)) return false;
    if (['npcMajorWords', 'npcMinorWords'].includes(key)) return Number.isSafeInteger(value) && value >= 1 && value <= 5000;
    if (['npcRelationshipMax', 'npcRelationshipMaxDefault'].includes(key)) return Number.isSafeInteger(value) && value >= 10 && value <= 10000;
    if (key === 'npcAddAsIsMode') return ['literal', 'ai_review'].includes(value);
    return typeof value === 'boolean';
}
export function validateNpcCardChanges(values) {
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length
        || Object.entries(values).some(([key, value]) => !validNpcCardValue(key, value))) throw new TypeError('Valid owning NPC/card preference fields are required.');
}
export function invalidNpcCardPreferences(value, changed) {
    return changed.some(key => NPC_CARD_FIELDS.includes(key) && value[key] !== undefined && !validNpcCardValue(key, value[key]))
        ? 'Invalid NPC/card preference value.' : null;
}
/** Factory prose is derived per committed campaign; custom instruction text remains literal. */
export function resolveNpcCategoryInstruction(settings, instruction) {
    return resolveLoreCategoryInstruction('NPC', settings, instruction);
}
export function resolveLoreCategoryInstruction(tag, settings, instruction, agent = false) {
    const key = String(tag).toLowerCase();
    const upgraded = key === 'npc' ? upgradeNpcCreationGuidance(instruction) : instruction;
    if (upgraded && upgraded !== DEFAULT_MODULES[key]?.instruction) return upgraded;
    if (key === 'npc') return buildNpcInstruction(settings.npcMajorWords, settings.npcMinorWords, false, settings, agent);
    if (key === 'loc') return buildLocInstruction(settings, agent);
    if (key === 'fac') return buildFacInstruction(settings, agent);
    return instruction || '';
}

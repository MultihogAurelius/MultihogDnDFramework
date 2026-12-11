import { isCombatMemoActive } from './combat-state.js';
import { findActiveUnlockedBaseOverride } from '../extensions/multihog/src/state/section-enabled.js';

const ALL_TOOLS_DICE_DEFINITIONS = [
    {
        'type': 'function',
        'function': {
            'name': 'RollTheDice',
            'description': 'Rolls dice against a target number and returns the result with pass/fail. Use for ALL targeted checks: attacks (dc = target AC), skill checks, saving throws, and percentage / existence checks (1d100, compare lte). Never use for flat untargeted rolls like damage, healing, or initiative (use RollFlat). Each invocation takes ONE formula; issue parallel calls in the same turn for multiple rolls.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'who': {
                        'type': 'string',
                        'description': 'The name of the persona rolling the dice',
                    },
                    'for': {
                        'type': 'string',
                        'description': 'What is being rolled for, 1-3 words (e.g. \'Longsword attack\', \'Ref save\', \'Stealth check\')',
                    },
                    'formula': {
                        'type': 'string',
                        'description': 'A SINGLE dice formula, e.g. "1d20+5", "1d100", "2d20kh1+4" (advantage), "2d20kl1+4" (disadvantage), "1d20+1d4+2". Provide EXACTLY ONE formula per call — never comma-join formulas. Issue multiple parallel calls in the same turn for multiple rolls.',
                    },
                    'dc': {
                        'type': 'number',
                        'description': 'Target number anchored BEFORE rolling. For attacks: target AC. For checks/saves (compare=gte): Difficulty Class (roll >= dc = SUCCESS). For 1d100 percentage/existence checks (compare=lte): trigger % chance (roll <= dc = HIT).',
                    },
                    'compare': {
                        'type': 'string',
                        'description': 'Optional. "gte" (default for non-d100): roll >= dc = SUCCESS. "lte" (default for 1d100): roll <= dc% = HIT.',
                    },
                },
                'required': [
                    'who',
                    'for',
                    'formula',
                    'dc',
                ],
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'RollFlat',
            'description': 'Rolls dice and returns the numeric total with NO target DC. Use ONLY for untargeted rolls: weapon/spell damage, healing, initiative, fall/trap damage, and random durations or quantities. NEVER use for skill checks, saves, attacks, or % checks (use RollTheDice). Each invocation takes ONE formula; issue parallel calls in the same turn alongside RollTheDice when bundling attacks and damage.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'who': {
                        'type': 'string',
                        'description': 'The name of the persona or source rolling the dice',
                    },
                    'for': {
                        'type': 'string',
                        'description': 'What is being rolled for, 1-3 words (e.g. \'Longsword damage\', \'Initiative\', \'Healing potion\')',
                    },
                    'formula': {
                        'type': 'string',
                        'description': 'A SINGLE dice formula, e.g. "1d20+2", "1d12+4", "2d8+5", "6d6". Provide EXACTLY ONE formula per call — never comma-join formulas.',
                    },
                },
                'required': [
                    'who',
                    'for',
                    'formula',
                ],
            },
        },
    },
];

/** Definitions are frozen with the committed prompt, never toggled by browser events. */
export function buildDiceToolDefinitions(settings) {
    if (settings.allToolsRng) return settings.enabled === false ? [] : structuredClone(ALL_TOOLS_DICE_DEFINITIONS);
    const definitions = [];
    const managedCombat = settings.enabled !== false && !settings.paused && !settings.customSysprompt
        && settings.rngEnabled && settings.diceFunctionTool
        && !findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, 'rng_system')
        && isCombatMemoActive(settings.currentMemo);
    if (settings.enabled === false || managedCombat) return definitions;
    const add = ({ name, description, parameters }) => definitions.push({ type: 'function', function: { name, description, parameters } });
    const isLegacy = settings.legacyDiceNaming;

    // Unified roller: skill/attack DCs (gte) and percentage/existence checks (lte / 1d100).
    // Global d100 Mode still uses RollTheDiceD100 below; it is not removed.
    if (settings.rngToolD20) {
        const baseFormula = '1d20';
        const formulaDescription = `A SINGLE dice formula to roll per invocation, e.g. "${baseFormula}", "1d100", "2d6+3", "${baseFormula}+5". Supports one or more die groups joined by + or - (e.g. "${baseFormula}+1d4+2"), and keep/drop modifiers (e.g. "2d20kh1" for advantage, "2d20kl1" for disadvantage). Provide EXACTLY ONE formula string per call — do NOT comma-separate multiple formulas in one invocation. When several independent rolls are needed, issue multiple parallel RollTheDice invocations in the same turn (e.g. initiative for each combatant, existence check then detection, or random-event occurrence + type). Use formula "1d100" with compare "lte" for percentage / existence checks.`;

        const rollDiceSchema = isLegacy ? {
            type: 'object',
            properties: {
                who: { type: 'string', description: 'The name of the persona rolling the dice' },
                formula: { type: 'string', description: formulaDescription.replace(baseFormula, '1d6') },
            },
            required: ['who', 'formula'],
        } : {
            type: 'object',
            properties: {
                who: { type: 'string', description: 'The name of the persona rolling the dice' },
                for: { type: 'string', description: 'What is being rolled for, 1-3 words' },
                formula: { type: 'string', description: formulaDescription },
                dc: { type: 'number', description: 'For skill/attack checks (compare=gte): Difficulty Class — roll ≥ dc = SUCCESS. For percentage / existence checks (compare=lte or formula 1d100): the trigger % chance — roll ≤ dc = HIT. Always pass the probability directly (e.g. 35 for Dangerous-tier existence). Anchors difficulty BEFORE the roll is made.' },
                compare: { type: 'string', description: 'Optional. "gte" (default for non-d100 formulas): roll ≥ dc = SUCCESS. "lte" (default for 1d100 / percentage formulas): roll ≤ dc% = HIT. Use lte for existence checks and other percentage odds.' },
            },
            required: ['who', 'for', 'formula', 'dc'],
        };

        add({
            name: 'RollTheDice',
            description: 'Rolls dice using the provided formula and returns the numeric result. Use for skill/attack checks (1d20+mod vs DC, compare gte) and percentage / existence checks (1d100 vs %, compare lte). Each invocation takes one formula. For multiple independent rolls, issue parallel invocations in the same turn — never comma-join formulas into one call.',
            parameters: rollDiceSchema,
        });
    }

    // Explicit global d100 Mode / dedicated d100 tool — kept for percentage-based rulesets.
    // Thin alias of the unified roller with forced 1d100 + lte semantics.
    if (settings.rngToolD100) {
        const baseFormula = '1d100';
        const formulaDescription = `A SINGLE dice formula to roll per invocation, e.g. "${baseFormula}", "2d6+3", "${baseFormula}+5". Supports one or more die groups joined by + or - (e.g. "${baseFormula}+1d4+2"), and keep/drop modifiers. Provide EXACTLY ONE formula string per call — do NOT comma-separate multiple formulas in one invocation. When several independent rolls are needed, issue multiple parallel RollTheDiceD100 invocations in the same turn.`;

        const rollDiceSchema = {
            type: 'object',
            properties: {
                who: { type: 'string', description: 'The name of the persona rolling the dice' },
                for: { type: 'string', description: 'What is being rolled for, 1-3 words' },
                formula: { type: 'string', description: formulaDescription },
                dc: { type: 'number', description: 'The success/trigger percentage chance for this roll (roll-under system). Set this to the actual % probability of success or occurrence (e.g. 83 for an 83% chance to hit/succeed, or 25 for a 25% hazard failure chance). A roll ≤ dc = HIT/SUCCESS/TRIGGER, a roll > dc = MISS/FAILURE/NO-TRIGGER. Do NOT invert the percentage — always pass the probability directly.' },
            },
            required: ['who', 'for', 'formula', 'dc'],
        };

        add({
            name: 'RollTheDiceD100',
            description: 'Rolls a d100 (1-100) using the provided formula and returns the numeric result. Use for percentage-based rulesets (global d100 Mode) and percentage probability checks. Each invocation takes one formula (e.g. "1d100"). For multiple independent rolls, issue parallel invocations in the same turn. The dc parameter is the direct success/trigger percentage (roll ≤ dc = success). In a normal d20 game, prefer RollTheDice with formula "1d100" and compare "lte" instead.',
            parameters: rollDiceSchema,
        });
    }

    return definitions;
}

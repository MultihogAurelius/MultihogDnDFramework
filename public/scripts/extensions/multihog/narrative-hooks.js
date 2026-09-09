/**
 * narrative-hooks.js — Multihog D&D Framework
 * RNG engine, dice tools, swipe/relationship handlers, and narrative collector.
 * Server-owned generation owns prompt composition and post-turn agent cadence.
 *
 * Imports: state-manager.js
 * Imported by: index.js (registration)
 */

import { getSettings, persistRelationshipState, getNpcRelationshipMax, clampRelationshipValue, relationshipBarPct, applyRelTierBadgeElement, showRelationshipFloatFeedback, getActiveChatId, getRelationshipUpdateMode, RELATIONSHIP_UPDATE_MODES } from './state-manager.js';
import { isCombatActive } from './llm-client.js';
import { cleanMessageContent } from './memo-processor.js';
import { runRouterPass, saveSceneToLorebook, getLorebookManifest, rollbackRouterPass, isRouterRunning } from './router.js';
import { maybeRollbackMapUpdaterForSwipe, stopMapUpdaterPass } from './map-updater.js';
import { maybeRollbackMapEvolutionForSwipe, stopMapEvolutionPass } from './map-evolution.js';
import { shiftMemoAndMapHistory } from './src/state/dungeon-map-history.js';
import { canCommitPassForChat } from './src/state/pass-affinity.js';
import { recordSchedulerEvent } from './swipe-scheduler-debug.js';
import { runtimeState } from './src/app/runtime-state.js';
import { isPercentFormula, resolveDiceCompare } from './src/state/dice-compare.js';
import { isLorebookAgentRuntimeActive, isLocationMappingEnabled } from './src/state/section-enabled.js';
import { runMapArchitect } from './map-architect.js';
import { isMapArchitectTextOpener } from './map-architect-opener.js';
export { isPercentFormula, resolveDiceCompare };

// ── Dice naming helpers ────────────────────────────────────────────────────────

export function getDiceToolName() {
    const settings = getSettings();
    return settings.diceD100Mode ? 'RollTheDiceD100' : 'RollTheDice';
}


export function getDiceCommandName() {
    return 'roll';
}

export function getDiceCommandAliases() {
    return ['r'];
}

// ── RNG Engine ─────────────────────────────────────────────────────────────────

export const RNG_QUEUE_LEN = 12;
export const RNG_QUEUE_VERSION = 'v7.0';
export const RNG_QUEUE_TAG_D20 = `[RNG_QUEUE ${RNG_QUEUE_VERSION}]`;
export const RNG_QUEUE_TAG_D100 = `[RNG_QUEUE_d100 ${RNG_QUEUE_VERSION}]`;

export function rollDie(sides) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(4294967296 / sides) * sides;
    let roll;
    do { crypto.getRandomValues(buf); roll = buf[0]; } while (roll >= limit);
    return (roll % sides) + 1;
}

export function makeRngQueue(n, forceD100) {
    const settings = getSettings();
    const d100Mode = forceD100 !== undefined ? !!forceD100 : !!settings.diceD100Mode;
    const len = n !== undefined && n !== RNG_QUEUE_LEN ? n : (d100Mode ? 30 : RNG_QUEUE_LEN);
    const out = [];
    for (let i = 0; i < len; i++) {
        if (d100Mode) {
            out.push({
                d100: rollDie(100),
            });
        } else {
            out.push({
                d20: rollDie(20),
                d4:  rollDie(4),
                d6:  rollDie(6),
                d8:  rollDie(8),
                d10: rollDie(10),
                d12: rollDie(12),
            });
        }
    }
    return out;
}

export function formatRngQueueLine(lineNum, dice, d100Mode = false) {
    if (d100Mode) {
        return `${lineNum}: d100=${dice.d100}`;
    }
    return `${lineNum}: d20=${dice.d20} d4=${dice.d4} d6=${dice.d6} d8=${dice.d8} d10=${dice.d10} d12=${dice.d12}`;
}

export function buildRngBlock(queue, d100Mode = false) {
    const turnId = Date.now();
    const lines = queue.map((dice, i) => formatRngQueueLine(i + 1, dice, d100Mode));
    if (d100Mode) {
        return `${RNG_QUEUE_TAG_D100}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE_d100]\n\n`;
    }
    return `${RNG_QUEUE_TAG_D20}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE]\n\n`;
}

// ── Dice rolling ───────────────────────────────────────────────────────────────

/**
 * Rolls a single die-group term (e.g. "2d6kh1", "d20", "3d8dl1") and returns
 * the sum of the kept dice, plus an array of all individual raw rolls.
 * Returns null if the token isn't a valid die-group.
 */
function rollSingleGroup(token) {
    // Matches: optional count, dSides, optional keep/drop op, optional trailing int modifiers
    const regex = /^([1-9]\d*)?d([1-9]\d*)(?:([kd][hl]?)([1-9]\d*))?((?:[+-]\d+)*)$/i;
    const match = token.match(regex);
    if (!match) return null;

    const numDice = match[1] ? parseInt(match[1], 10) : 1;
    const numSides = parseInt(match[2], 10);
    const opType   = match[3] ? match[3].toLowerCase() : null;
    const opCount  = match[4] ? parseInt(match[4], 10) : 0;
    const modifierStr = match[5] || '';

    if (numDice > 100) return null;

    const rolls = [];
    for (let i = 0; i < numDice; i++) rolls.push(rollDie(numSides));

    let keptRolls = [...rolls];
    if (opType && opCount > 0) {
        keptRolls.sort((a, b) => a - b);
        if (opType.startsWith('k')) {
            keptRolls = opType === 'kl'
                ? keptRolls.slice(0, opCount)
                : keptRolls.slice(-opCount);
        } else if (opType.startsWith('d')) {
            keptRolls = opType === 'dh'
                ? keptRolls.slice(0, Math.max(0, numDice - opCount))
                : keptRolls.slice(opCount);
        }
    }

    let modifier = 0;
    const modMatches = modifierStr.match(/[+-]\d+/g);
    if (modMatches) {
        for (const m of modMatches) modifier += parseInt(m, 10);
    }

    return {
        kept: keptRolls.reduce((s, v) => s + v, 0) + modifier,
        rolls,
    };
}

/**
 * Parses and rolls a (possibly compound) dice formula such as:
 *   "1d20+1d4+10"  →  rolls 1d20, rolls 1d4, adds flat 10
 *   "2d6kh1-1"     →  keep-highest-1 of 2d6, subtract 1
 *   "d20+7"        →  simple 1d20 + 7
 *
 * Returns { total: string, rolls: string[] } or null if the formula is invalid.
 * The `rolls` array contains every individual raw die value across all groups,
 * in left-to-right order.
 */
function parseAndRoll(formula) {
    const cleanFormula = formula.replace(/\s+/g, '');

    // Tokenise into signed terms: split on + or - that is NOT inside a die-group's
    // trailing modifier (we re-attach the sign to each token for signed integers).
    // Strategy: split on any + or - that is preceded by a digit (end of a term).
    const tokenRegex = /([+-]?(?:[1-9]\d*)?d[1-9]\d*(?:[kd][hl]?[1-9]\d*)?(?:[+-]\d+)*|[+-]?\d+)/gi;
    const tokens = cleanFormula.match(tokenRegex);

    // Must have at least one token and the whole formula must be covered
    if (!tokens || tokens.join('').replace(/\+/g, '').length !== cleanFormula.replace(/\+/g, '').length) {
        // Fallback: try legacy single-group path for full backwards compat
        return rollSingleGroup(cleanFormula);
    }

    // Need at least one die-group for this to be meaningful
    const hasDie = tokens.some(t => /d/i.test(t));
    if (!hasDie) return null;

    let total = 0;
    const allRolls = [];

    for (const rawToken of tokens) {
        // Determine sign prefix
        const sign   = rawToken.startsWith('-') ? -1 : 1;
        const token  = rawToken.replace(/^[+-]/, '');

        if (/d/i.test(token)) {
            // Die group
            const result = rollSingleGroup(token);
            if (!result) return null;           // malformed — abort entirely
            total += sign * result.kept;
            for (const r of result.rolls) allRolls.push(String(sign < 0 ? -r : r));
        } else {
            // Plain integer
            const n = parseInt(token, 10);
            if (isNaN(n)) return null;
            total += sign * n;
        }
    }

    return {
        total: String(total),
        rolls: allRolls,
    };
}

/**
 * Some callers (usually an LLM tool call) mangle the formula by joining
 * multiple die groups with a comma instead of `+` (e.g. "1d20+1,1d20+1"),
 * often just the same formula repeated. Since the tool only ever returns a
 * single result, we recover by taking the first comma-separated segment
 * that parses as a valid formula, rather than failing the whole roll.
 * Returns the original string unchanged if there's no comma.
 */
function sanitizeFormula(value) {
    if (!value.includes(',')) return value;
    const parts = value.split(',').map(p => p.trim()).filter(Boolean);
    for (const part of parts) {
        if (parseAndRoll(part) || (SillyTavern.libs.droll && SillyTavern.libs.droll.validate(part))) {
            return part;
        }
    }
    return parts[0] || value;
}

export async function doDiceRoll(customDiceFormula, quiet = false) {
    const settings = getSettings();
    const d100Mode = !!settings.diceD100Mode;
    const defaultFormula = d100Mode ? '1d100' : '1d20';
    const nullValue = { total: '', rolls: [] };
    let value = typeof customDiceFormula === 'string' ? customDiceFormula.trim() : defaultFormula;

    if (value === 'custom') {
        const { Popup } = SillyTavern.getContext();
        value = await Popup.show.input('Enter the dice formula:<br><i>(for example, <tt>2d6</tt>)</i>', '', 'Roll', { cancelButton: 'Cancel' });
    }

    if (!value) return nullValue;

    value = sanitizeFormula(value);

    // Try custom/advanced parser first
    const customResult = parseAndRoll(value);
    if (customResult) {
        if (!quiet) {
            const context = SillyTavern.getContext();
            context.sendSystemMessage('generic', `${context.name1} rolls a ${value}. The result is: ${customResult.total} (${customResult.rolls.join(', ')})`, { isSmallSys: true });
        }
        return { ...customResult, formula: value };
    }

    // Fall back to standard droll library
    const droll = SillyTavern.libs.droll;
    if (droll) {
        const isValid = droll.validate(value);
        if (isValid) {
            const result = droll.roll(value);
            if (result) {
                if (!quiet) {
                    const context = SillyTavern.getContext();
                    context.sendSystemMessage('generic', `${context.name1} rolls a ${value}. The result is: ${result.total} (${result.rolls.join(', ')})`, { isSmallSys: true });
                }
                return { total: String(result.total), rolls: result.rolls.map(String), formula: value };
            }
        }
    } else {
        toastr['error']('Dice library (droll) not found.');
    }

    // Failsafe: never return empty/zero — that would auto-fail any DC check.
    toastr['warning'](`Invalid dice formula "${value}" — defaulting to ${defaultFormula}.`);
    const fallbackRoll = rollDie(d100Mode ? 100 : 20);
    if (!quiet) {
        const context = SillyTavern.getContext();
        context.sendSystemMessage('generic', `${context.name1} tried to roll an invalid formula ("${value}"), defaulting to ${defaultFormula}. The result is: ${fallbackRoll}`, { isSmallSys: true });
    }
    return { total: String(fallbackRoll), rolls: [String(fallbackRoll)], formula: defaultFormula, invalidFormula: value };
}

// ── Tool & slash command registration ─────────────────────────────────────────

/**
 * Shared RollTheDice / RollTheDiceD100 action body.
 * @param {object} args
 * @param {{ defaultFormula?: string, forceLte?: boolean, isLegacy?: boolean }} [opts]
 */
async function executeDiceToolAction(args, opts = {}) {
    const isLegacy = !!opts.isLegacy;
    const requestedFormula = args?.formula || opts.defaultFormula || (isLegacy ? '1d6' : '1d20');
    const roll = await doDiceRoll(requestedFormula, true);
    const total = parseInt(roll.total) || 0;
    const formula = roll.formula || requestedFormula;
    const invalidNote = roll.invalidFormula
        ? ` (requested formula "${roll.invalidFormula}" was invalid, defaulted to ${formula})`
        : '';

    if (isLegacy) {
        return (args.who
            ? `${args.who} rolls a ${formula}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
            : `The result of a ${formula} roll is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;
    }

    const dc = Number(args?.dc) || 0;
    const compare = opts.forceLte ? 'lte' : resolveDiceCompare(args?.compare, formula);
    const forStr = args.for ? ` (${args.for})` : ''
    let result = (args.who
        ? `${args.who}${forStr} rolls a ${formula} against DC ${dc}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
        : `The result${forStr} of a ${formula} roll against DC ${dc} is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;

    if (dc > 0) {
        if (compare === 'lte') {
            const success = total <= dc;
            result += ` (Result: ${total} ≤ ${dc}% → ${success ? 'HIT' : 'MISS'})`;
        } else {
            const success = total >= dc;
            result += ` (Result: ${success ? 'SUCCESS' : 'FAILURE'})`;
        }
    }
    return result;
}

export function registerMapArchitectTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;
        unregisterFunctionTool('CreateDungeonMap');
        unregisterFunctionTool('CreateAreaMap');

        const settings = getSettings();
        if (!isLocationMappingEnabled(settings)) return;
        if (isMapArchitectTextOpener(settings)) return;
        registerFunctionTool({
            name: 'CreateAreaMap',
            displayName: 'Map Architect',
            description: 'Create and save one private objective map. You are also a soft map editor: a map may be created and attached from anywhere, without moving the player and without first creating a BUILDING. For a standalone map, omit attachTo. For a nested map, set attachTo.site to the exact existing parent map and attachTo.cell to the exact parent AREA that receives the gateway. site names the new child map; attachTo.cell names where it belongs, so similar names such as Cellar Crypt and Cellar Crypt Dungeon remain different. Example: site="Cellar Crypt Dungeon", attachTo={site:"Malarkey Monument", cell:"Cellar Crypt"}. Request only DUNGEON, INTERIOR, or SETTLEMENT; runtime creates/promotes the appropriate SUB* gateway, canonical path, host metadata, and inactive-parent edit. Explicit attachTo never changes the Location footer or implies entry. Nesting is limited to three mapped levels. If attachTo is omitted while a mapped site is active, runtime may use the active cell as shorthand. Never create placeholder structures, move the party merely to authorize creation, map OBJECT props/wilderness/roads/districts, or call again after success. include[] remains creation-only for a new SETTLEMENT that absorbs exact standalone DUNGEON/INTERIOR peers.',
            parameters: {
                type: 'object',
                properties: {
                    site: { type: 'string', description: 'Name of the map being created. For a new dungeon/interior you are about to enter, invent this name now — it does not need to match the current Location footer. After the map is saved, copy this exact name into the footer. Never translate an already-mapped name.' },
                    entrance: { type: 'string', description: 'Exact first area inside the new map: a gate, threshold, landing, door, square, or docks. Never translate it. Explicit offsite attachment leaves it UNREVEALED; active-location creation marks it VISITED.' },
                    kind: { type: 'string', enum: ['DUNGEON', 'SETTLEMENT', 'INTERIOR'], description: 'DUNGEON = high-risk room-scale site. INTERIOR = significant lower-risk multi-room site. SETTLEMENT = city/town/village district-scale graph.' },
                    scale: { type: 'string', enum: ['SMALL', 'MEDIUM', 'LARGE'], description: 'Geographic size, not danger. DUNGEON: SMALL 4-7 rooms, MEDIUM 7-12, LARGE 12-20. SETTLEMENT: SMALL 4-7 districts, MEDIUM 6-10, LARGE 8-14.' },
                    threat: { type: 'string', enum: ['NONE', 'LOW', 'MODERATE', 'HIGH', 'DEADLY'], description: 'Site danger for occupancy and trap density. NONE forbids invented active danger. Independent of party level and scale.' },
                    prompt: { type: 'string', description: 'Complete private map-generation guidance: purpose/history, topology, expected inhabitants or danger, tone, and anything that must not be contradicted. This can be detailed. Prompt facts do not by themselves grant player knowledge.' },
                    brief_description: { type: 'string', description: 'Brief current description of the site (1–2 sentences: what it is, notable features, typical atmosphere). Stored as the Location CORE General field, and as parent SUBDUNGEON/SUBINTERIOR gateway detail. Do not copy the full prompt.' },
                    attachTo: {
                        type: 'object',
                        additionalProperties: false,
                        description: 'Optional structural address for a nested map. Use it from any player location. Omit it only for a standalone map or when deliberately using the active-cell shorthand.',
                        properties: {
                            site: { type: 'string', description: 'Exact canonical name/path of the existing parent map being edited.' },
                            cell: { type: 'string', description: 'Exact existing AREA name on the parent map that receives the new map gateway. No BUILDING or asset is required.' },
                        },
                        required: ['site', 'cell'],
                    },
                    include: { type: 'array', items: { type: 'string' }, description: 'Optional only for first creation of a SETTLEMENT. Exact existing mapped DUNGEON/INTERIOR names to absorb as SUBDUNGEON/SUBINTERIOR peers.' },
                },
                required: ['site', 'entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description'],
            },
            action: async args => runMapArchitect(args),
            // Map Architect owns one persistent lifecycle toast. Returning no
            // tool-call message prevents SillyTavern from showing a duplicate.
            formatMessage: () => '',
        });
    } catch (error) {
        console.warn('[RPG Tracker] Could not register Map Architect tool:', error);
    }
}

/** Unregister CreateAreaMap and abort Map Updater / Map Evolution when Persistent Maps is off. */
export function syncLocationMappingRuntime() {
    registerMapArchitectTool();
    if (isLocationMappingEnabled(getSettings())) return;
    stopMapUpdaterPass();
    stopMapEvolutionPass();
    if (runtimeState.hasActiveDungeonMap) {
        runtimeState.hasActiveDungeonMap = false;
        runtimeState.syncAgentImmersionUi();
        void runtimeState.refreshImmersionView();
    }
}

export function registerDiceFunctionTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;

        unregisterFunctionTool('RollTheDice');
        unregisterFunctionTool('RollTheDiceD100');
        unregisterFunctionTool('FatbodyRollTheDice');
        unregisterFunctionTool('MultihogRollTheDice');

        const settings = getSettings();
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

            registerFunctionTool({
                name: 'RollTheDice',
                displayName: isLegacy ? 'Dice Roll' : 'Dice Roll (with DC)',
                description: 'Rolls dice using the provided formula and returns the numeric result. Use for skill/attack checks (1d20+mod vs DC, compare gte) and percentage / existence checks (1d100 vs %, compare lte). Each invocation takes one formula. For multiple independent rolls, issue parallel invocations in the same turn — never comma-join formulas into one call.',
                parameters: rollDiceSchema,
                action: async (args) => executeDiceToolAction(args, {
                    defaultFormula: isLegacy ? '1d6' : '1d20',
                    isLegacy,
                }),
                formatMessage: () => '',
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

            registerFunctionTool({
                name: 'RollTheDiceD100',
                displayName: 'Dice Roll d100 (with DC)',
                description: 'Rolls a d100 (1-100) using the provided formula and returns the numeric result. Use for percentage-based rulesets (global d100 Mode) and percentage probability checks. Each invocation takes one formula (e.g. "1d100"). For multiple independent rolls, issue parallel invocations in the same turn. The dc parameter is the direct success/trigger percentage (roll ≤ dc = success). In a normal d20 game, prefer RollTheDice with formula "1d100" and compare "lte" instead.',
                parameters: rollDiceSchema,
                action: async (args) => executeDiceToolAction(args, {
                    defaultFormula: '1d100',
                    forceLte: true,
                }),
                formatMessage: () => '',
            });
        }
    } catch (error) {
        console.error('[RPG Tracker] Error registering dice function tools', error);
    }
}

/**
 * Keeps function-tool visibility aligned with managed hybrid RNG context.
 * During combat the queue is the only mechanic, so remove the dice schemas;
 * outside combat restore the user's configured dice tools.
 */
export function syncDiceFunctionToolForRngContext(memo, manageHybrid = false) {
    if (!manageHybrid || !isCombatActive(memo)) {
        registerDiceFunctionTool();
        return;
    }

    try {
        const { unregisterFunctionTool } = SillyTavern.getContext();
        if (!unregisterFunctionTool) return;
        unregisterFunctionTool('RollTheDice');
        unregisterFunctionTool('RollTheDiceD100');
        unregisterFunctionTool('FatbodyRollTheDice');
        unregisterFunctionTool('MultihogRollTheDice');
    } catch (e) {
        console.warn('[RPG Tracker] Failed to unregister combat-disabled dice tools:', e);
    }
}

export function registerDiceSlashCommand() {
    const { SlashCommand, SlashCommandParser, ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } = SillyTavern.getContext();
    if (!SlashCommand || !SlashCommandParser) return;

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: getDiceCommandName(),
        aliases: getDiceCommandAliases(),
        callback: async (args, value) => {
            const quiet = String(args.quiet) === 'true';
            const s = getSettings();
            const defaultFormula = s.diceD100Mode ? '1d100' : (s.legacyDiceNaming ? '1d6' : '1d20');
            const result = await doDiceRoll(String(value || defaultFormula), quiet);
            return result.total;
        },
        helpString: 'Roll the dice.',
        returns: 'roll result',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Do not display the result in chat',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'dice formula, e.g. 2d6',
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorebookagent',
        aliases: ['lbagent', 'la', 'router'],
        callback: async (args, value) => {
            const settings = getSettings();
            const quiet = String(args.quiet) === 'true';
            const raw = String(value || '').trim();
            const lower = raw.toLowerCase();

            if (lower.startsWith('save')) {
                const hint = raw.slice(4).trim();
                await saveSceneToLorebook(hint);
                return 'Scene save requested.';
            }

            if (!isLorebookAgentRuntimeActive(settings)) {
                return 'Lorebook Agent is disabled.';
            }
            if (isRouterRunning()) {
                return 'Lorebook Agent is already running.';
            }

            /** @type {string|null} */
            let manualPrompt = null;
            /** @type {number|null} */
            let lookback = null;

            const lookbackRaw = args.lookback;
            if (lookbackRaw !== undefined && lookbackRaw !== null && String(lookbackRaw).trim() !== '') {
                const parsed = parseInt(String(lookbackRaw), 10);
                if (Number.isFinite(parsed) && parsed >= 1) lookback = parsed;
            }

            if (lower === '' || lower === 'run' || lower === 'research') {
                // null lookback → configured since-last-run / since-last-user / fixed lookback
                manualPrompt = null;
            } else {
                // Any other unnamed text is a Direct Command prompt
                manualPrompt = raw;
                if (lookback === null) lookback = settings.routerDirectLookback || 10;
            }

            const { chat } = SillyTavern.getContext();
            const combinedNarrative = getNarrativeBlocks(chat, -1, !!settings.routerIncludeHidden);
            if (!quiet && typeof toastr !== 'undefined') {
                toastr.info(
                    manualPrompt ? 'Running Lorebook Agent with specific command...' : 'Starting Lorebook Agent pass...',
                    'Lorebook Agent',
                );
            }
            await runRouterPass(combinedNarrative, manualPrompt, lookback, true);
            return manualPrompt ? 'Lorebook Agent command started.' : 'Lorebook Agent pass started.';
        },
        helpString: 'Run the Lorebook Agent (useful after /sendas, which does not auto-trigger it). '
            + 'Aliases: /la, /lbagent, /router. '
            + 'Usage: /lorebookagent | /lorebookagent run | /lorebookagent save [hint] | /lorebookagent &lt;direct command&gt;',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'lookback',
                description: 'Override lookback to N user turns (omit to use Lorebook Agent lookback settings)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'run | research | save [hint] | direct command text (omit to run a normal pass)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'statetracker',
        aliases: ['st'],
        callback: async (args, value) => {
            const settings = getSettings();
            const quiet = String(args.quiet) === 'true';
            const raw = String(value || '').trim();
            const lower = raw.toLowerCase();

            if (!settings.enabled) {
                return 'State Tracker is disabled.';
            }
            if (runtimeState.stateModelRunning) {
                return 'State Tracker is already running.';
            }
            if (typeof runtimeState.runStateModelPass !== 'function') {
                return 'State Tracker is not ready yet.';
            }

            /** @type {boolean} */
            let isFullAudit = false;
            /** @type {number|null} */
            let customLookbackN = null;

            const lookbackRaw = args.lookback;
            if (lookbackRaw !== undefined && lookbackRaw !== null && String(lookbackRaw).trim() !== '') {
                const parsed = parseInt(String(lookbackRaw), 10);
                if (Number.isFinite(parsed) && parsed >= 1) customLookbackN = parsed;
            }

            if (lower === 'full' || lower === 'audit') {
                isFullAudit = true;
            } else if (lower === '' || lower === 'run' || lower === 'regular' || lower === 'update') {
                // regular: since last user message (customLookbackN stays null unless lookback= was set)
            } else if (/^\d+$/.test(lower)) {
                customLookbackN = parseInt(lower, 10);
            } else if (lower.startsWith('lookback')) {
                const n = parseInt(lower.replace(/^lookback\s*/i, ''), 10);
                if (!Number.isFinite(n) || n < 1) {
                    return 'Usage: /statetracker lookback=N  or  /statetracker lookback N';
                }
                customLookbackN = n;
            } else {
                return 'Usage: /statetracker | /statetracker run | /statetracker full | /statetracker lookback=N';
            }

            const { chat } = SillyTavern.getContext();
            let narrative = '';
            if (isFullAudit) {
                narrative = '';
            } else if (customLookbackN !== null) {
                narrative = getNarrativeBlocks(chat, customLookbackN);
            } else {
                narrative = getNarrativeBlocks(chat, -1);
            }

            if (!isFullAudit && !narrative) {
                return 'No assistant message to parse.';
            }

            if (!quiet && typeof toastr !== 'undefined') {
                toastr.info(
                    isFullAudit ? 'Triggering Full Context Audit...' : 'Triggering manual State Update...',
                    'RPG Tracker',
                );
            }
            await runtimeState.runStateModelPass(narrative, isFullAudit, customLookbackN);
            return isFullAudit ? 'State Tracker full audit started.' : 'State Tracker update started.';
        },
        helpString: 'Run the State Tracker update (useful after /sendas, which does not auto-trigger it). '
            + 'Alias: /st. '
            + 'Usage: /statetracker | /statetracker run | /statetracker full | /statetracker lookback=N',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'lookback',
                description: 'Parse the last N assistant narrative blocks instead of since the last user message',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'run | regular | full | audit | lookback N | N (omit for a regular update)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'multihogresetui',
        aliases: ['rpgresetui', 'rtresetui'],
        callback: async (args) => {
            const quiet = String(args.quiet) === 'true';
            return runtimeState.resetTrackerUi({ quiet });
        },
        helpString: 'Emergency Multihog UI reset — rebuilds the State Tracker / Lorebook Agent panels and clears stuck layout (detached agent off-screen, missing tabs, hidden panel). Aliases: /rpgresetui, /rtresetui.',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
        ],
    }));
}

/**
 * Fuzzy-resolves an NPC name from narrative text to a compact lorebook ID.
 * Handles partial matches (e.g. "Holdyn" matches "Ser Holdyn"),
 * bracket-prefix stripping (e.g. "[Active] Elena" → "Elena"),
 * and picks the shortest label that contains the query for precision.
 * @param {string} name - The NPC name from the narrative annotation.
 * @returns {Promise<string|null>} The resolved compact ID or null.
 */
async function fuzzyResolveNpcName(name) {
    const query = name.toLowerCase().trim();
    if (!query) return null;

    const settings = getSettings();
    const manifest = await getLorebookManifest(true); // skipUpdate=true to prevent massive hard drive scan
    if (!manifest || !manifest.length) return null;

    // Only consider NPC entries (books ending in _npcs or _npc)
    const npcEntries = manifest.filter(e => {
        return /_npcs?$/i.test(e.book || '') || String(e.id || '').startsWith('NPC:');
    });

    let bestMatch = null;
    let bestDiff = Infinity;

    for (const entry of npcEntries) {
        // Strip bracketed prefixes like [Active], [NPC], etc.
        const rawLabel = (entry.comment || entry.label || '').replace(/^\[.*?\]\s*/i, '').trim();
        const labelLower = rawLabel.toLowerCase();

        if (!labelLower) continue;

        // Exact match — return immediately
        if (labelLower === query) return entry.id;

        // Fuzzy: check if query is a substring of the label or vice-versa
        // e.g. "Holdyn" matches "Ser Holdyn", "Elena" matches "Elena Brightforge"
        // Must be at least 3 characters to prevent single-letter or empty strings matching everything
        if (labelLower.length >= 3 && (labelLower.includes(query) || query.includes(labelLower))) {
            // Prefer the match with the smallest length difference to the query
            const diff = Math.abs(labelLower.length - query.length);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestMatch = entry.id;
            }
        }

        // Also check keywords for fuzzy match
        const keys = entry.keys || entry.key || [];
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
            const kLower = String(k).toLowerCase().trim();
            if (!kLower) continue;
            
            if (kLower === query) {
                bestMatch = entry.id;
                break;
            }
            if (kLower.length >= 3 && (kLower.includes(query) || query.includes(kLower))) {
                const diff = Math.abs(kLower.length - query.length);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestMatch = entry.id;
                }
                break;
            }
        }
    }

    return bestMatch;
}

/**
 * Restore the State Tracker memo when the user swipes to a different generation on the
 * last AI message. Uses rpgMemoActiveSwipe (not rpgActiveSwipe) so memo rollback stays
 * independent of the relationship swipe tracker.
 * @returns {{ anyChanged: boolean }}
 */
function applyMemoSwipeRollback(lastAiMsg, settings) {
    let anyChanged = false;
    if (settings.stateTrackerSwipeRollback === false || !lastAiMsg) {
        return { anyChanged };
    }

    lastAiMsg.extra = lastAiMsg.extra || {};
    const swipeId = lastAiMsg.swipe_id ?? 0;
    const prevSwipeId = lastAiMsg.extra.rpgMemoActiveSwipe ?? lastAiMsg.extra.rpgActiveSwipe;

    if (prevSwipeId !== undefined && prevSwipeId !== swipeId) {
        let targetMemo = lastAiMsg.extra.rpgMemoResult?.[swipeId];
        if (typeof targetMemo !== 'string') {
            targetMemo = lastAiMsg.extra.rpgMemoRollback?.[prevSwipeId] || lastAiMsg.extra.rpgMemoRollback?.[swipeId];
        }

        if (typeof targetMemo === 'string') {
            console.log(`[RPG Tracker] State swipe detected (${prevSwipeId}→${swipeId}): restoring memo snapshot.`);
            recordSchedulerEvent('memo_swipe_rollback', { prevSwipeId, swipeId, targetMemoLen: targetMemo.length });
            settings.currentMemo = targetMemo;

            if (Array.isArray(settings.memoHistory)) {
                const baseMemo = lastAiMsg.extra.rpgMemoRollback?.[prevSwipeId] || lastAiMsg.extra.rpgMemoRollback?.[swipeId];
                if (targetMemo === baseMemo) {
                    if (settings.memoHistory[0] !== baseMemo) {
                        shiftMemoAndMapHistory(settings);
                        if (settings.historyIndex !== undefined && settings.historyIndex > 0) settings.historyIndex--;
                    }
                } else {
                    settings.memoHistory[0] = targetMemo;
                }
            }

            if (lastAiMsg.extra.rpgMemoRollback) delete lastAiMsg.extra.rpgMemoRollback[swipeId];

            runtimeState.updateUiMemo(targetMemo);
            anyChanged = true;
        }
    }

    lastAiMsg.extra.rpgMemoActiveSwipe = swipeId;
    return { anyChanged };
}

/**
 * Undo/re-apply friendship/affection deltas when the user swipes between generations
 * on the last AI message. Shared by MESSAGE_SWIPED and the pre-generation interceptor.
 * @returns {{ anyChanged: boolean, bailEarly: boolean }}
 */
function applyRelationshipSwipeRollback(lastAiMsg, settings) {
    let anyChanged = false;
    if (!settings.npcRelationshipBars || !lastAiMsg) return { anyChanged, bailEarly: false };

    lastAiMsg.extra = lastAiMsg.extra || {};
    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);

    if (Array.isArray(lastAiMsg.extra.rpgProcessedTags)) {
        lastAiMsg.extra.rpgProcessedTags = { [swipeId]: lastAiMsg.extra.rpgProcessedTags };
    } else if (!lastAiMsg.extra.rpgProcessedTags) {
        lastAiMsg.extra.rpgProcessedTags = {};
    }
    lastAiMsg.extra.rpgRollbackData = lastAiMsg.extra.rpgRollbackData || {};

    const alreadyScanned = lastAiMsg.extra.rpgProcessedTags[swipeId] !== undefined;

    if (lastAiMsg.extra.rpgActiveSwipe !== undefined && lastAiMsg.extra.rpgActiveSwipe !== swipeId) {
        const prevSwipeId = lastAiMsg.extra.rpgActiveSwipe;
        console.log(`[RPG Tracker] Relationship swipe change: prev=${prevSwipeId}, current=${swipeId}`);
        recordSchedulerEvent('relationship_swipe_change', { prevSwipeId, swipeId });

        if (lastAiMsg.extra.rpgRollbackData[prevSwipeId]) {
            console.log(`[RPG Tracker] Rolling back previous swipe ${prevSwipeId} relationship allocations.`);
            for (const rb of lastAiMsg.extra.rpgRollbackData[prevSwipeId]) {
                if (settings.npcRelationshipValues && settings.npcRelationshipValues[rb.npcId]) {
                    const current = settings.npcRelationshipValues[rb.npcId][rb.field] ?? 0;
                    if (rb.expectedValue !== undefined && current !== rb.expectedValue) {
                        console.log(`[RPG Tracker] Aborting rollback for ${rb.npcId}: User manually edited slider.`);
                        continue;
                    }
                    settings.npcRelationshipValues[rb.npcId][rb.field] = clampRelationshipValue(current - rb.actualAppliedDelta, relMax);
                }
                if (settings.npcRelationshipLog && Array.isArray(settings.npcRelationshipLog[rb.npcId])) {
                    settings.npcRelationshipLog[rb.npcId] = settings.npcRelationshipLog[rb.npcId].filter(l => l.timestamp !== rb.logTimestamp);
                }
            }
            anyChanged = true;
        }

        if (alreadyScanned) {
            if (lastAiMsg.extra.rpgRollbackData[swipeId]?.length > 0) {
                console.log(`[RPG Tracker] Re-applying saved allocations for swipe ${swipeId}`);
                for (const rb of lastAiMsg.extra.rpgRollbackData[swipeId]) {
                    if (settings.npcRelationshipValues && settings.npcRelationshipValues[rb.npcId]) {
                        const current = settings.npcRelationshipValues[rb.npcId][rb.field] ?? 0;
                        const newValue = clampRelationshipValue(current + rb.actualAppliedDelta, relMax);
                        settings.npcRelationshipValues[rb.npcId][rb.field] = newValue;
                        rb.expectedValue = newValue;
                        rb.newValue = newValue;
                    }
                    if (settings.npcRelationshipLog) {
                        settings.npcRelationshipLog[rb.npcId] = settings.npcRelationshipLog[rb.npcId] || [];
                        const hasLog = settings.npcRelationshipLog[rb.npcId].some(l => l.timestamp === rb.logTimestamp);
                        if (!hasLog) {
                            settings.npcRelationshipLog[rb.npcId].push({
                                timestamp: rb.logTimestamp,
                                field: rb.field,
                                delta: rb.delta,
                                newValue: settings.npcRelationshipValues[rb.npcId][rb.field],
                                source: 'Swipe restore'
                            });
                            if (settings.npcRelationshipLog[rb.npcId].length > 50) {
                                settings.npcRelationshipLog[rb.npcId].shift();
                            }
                        }
                    }
                }
                anyChanged = true;
            }
            lastAiMsg.extra.rpgActiveSwipe = swipeId;
            return { anyChanged, bailEarly: true };
        }

        lastAiMsg.extra.rpgProcessedTags[swipeId] = [];
        lastAiMsg.extra.rpgRollbackData[swipeId] = [];
    }

    lastAiMsg.extra.rpgActiveSwipe = swipeId;
    lastAiMsg.extra.rpgProcessedTags[swipeId] = lastAiMsg.extra.rpgProcessedTags[swipeId] || [];
    lastAiMsg.extra.rpgRollbackData[swipeId] = lastAiMsg.extra.rpgRollbackData[swipeId] || [];

    return { anyChanged, bailEarly: false };
}

/**
 * If the Lorebook Agent's most recent pass ran while `msg` was showing a swipe that is
 * no longer active (i.e. the user swiped away from it), undo that pass and prime the
 * run-every throttle so the agent fires again on the very next generation. This keeps
 * "Run every N msgs" swipe-safe: without it, a discarded swipe's content would still
 * count toward (and advance past) the "since last run" watermark, permanently skipping
 * that segment of the conversation from the agent's view.
 * @param {any} msg - The last AI message, as resolved by the caller.
 */
async function maybeRollbackRouterPassForSwipe(msg) {
    if (!msg?.extra || msg.extra.rpgRouterRanForSwipe === undefined) return;

    const currentSwipeId = msg.swipe_id ?? 0;
    if (msg.extra.rpgRouterRanForSwipe === currentSwipeId) return;

    if (isRouterRunning()) return;

    const settings = getSettings();
    if (settings.routerSwipeRollback === false) {
        recordSchedulerEvent('la_swipe_rollback_skipped', {
            reason: 'setting_disabled',
            fromSwipe: msg.extra.rpgRouterRanForSwipe,
            toSwipe: currentSwipeId,
        });
        clearRouterSwipeMarkers(msg);
        return;
    }

    const runId = msg.extra.rpgRouterRunId;
    const postWm = msg.extra.rpgRouterPostPassWatermark;
    const historyIndex = 0;

    console.log(`[RPG Tracker] Lorebook Agent pass was based on abandoned swipe ${msg.extra.rpgRouterRanForSwipe}→${currentSwipeId}; rolling back and re-priming run-every.`);
    recordSchedulerEvent('la_swipe_rollback_attempt', { historyIndex, runId, fromSwipe: msg.extra.rpgRouterRanForSwipe, toSwipe: currentSwipeId });
    const ok = await rollbackRouterPass();
    if (ok) {
        clearRouterSwipeMarkers(msg);
        const primeTo = Math.max(0, (settings.routerRunEvery || 1) - 1);
        setRouterAutoTick(primeTo, 'swipe_la_rollback_prime', { runEvery: settings.routerRunEvery || 1 });
        recordSchedulerEvent('la_swipe_rollback_ok', { primedTick: primeTo });
    } else {
        console.warn('[RPG Tracker] Auto-rollback of Lorebook Agent pass failed; markers kept for retry.');
        recordSchedulerEvent('la_swipe_rollback_failed', { historyIndex, runId });
    }
}

async function maybeRollbackAgentsForSwipe(msg, { lorebook = true } = {}) {
    const mapRolled = await maybeRollbackMapUpdaterForSwipe(msg);
    if (mapRolled) {
        const primeTo = Math.max(0, (getSettings().mapUpdaterRunEvery || 1) - 1);
        setMapUpdaterAutoTick(primeTo, 'swipe_map_updater_rollback_prime');
    } else {
        // Occupancy snapshots earlier in the same turn; restoring evolution after
        // occupancy rollback would undo that occupancy restore.
        await maybeRollbackMapEvolutionForSwipe(msg);
    }
    if (lorebook) await maybeRollbackRouterPassForSwipe(msg);
}

function clearRouterSwipeMarkers(msg) {
    if (!msg?.extra) return;
    delete msg.extra.rpgRouterRanForSwipe;
    delete msg.extra.rpgRouterRunId;
    delete msg.extra.rpgRouterPrePassWatermark;
    delete msg.extra.rpgRouterPostPassWatermark;
}

/**
 * Handles memo, relationship, and Lorebook Agent rollback when a message is edited or swiped.
 */
export async function handleRelationshipSwipeChange() {
    if (_rpgIsGenerating) {
        recordSchedulerEvent('rel_tags_skipped', { reason: 'is_generating' });
        return;
    }
    
    const settings = getSettings();
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat;
    if (!chat || !chat.length) {
        console.log('[RPG Tracker] Relationship swipe handler: ABORT - No chat found.');
        return;
    }

    // Find the last AI message
    let lastAiMsg = null;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (!chat[i].is_user && !chat[i].is_system) {
            lastAiMsg = chat[i];
            break;
        }
    }
    if (!lastAiMsg) {
        console.log('[RPG Tracker] Relationship swipe handler: ABORT - No last AI message found.');
        return;
    }

    if (getRelationshipUpdateMode(settings) === RELATIONSHIP_UPDATE_MODES.REGEX) {
        await applyNarrativeRelationshipRegex(lastAiMsg, settings, ctx);
        await maybeRollbackAgentsForSwipe(lastAiMsg);
        return;
    }
    
    // Relationship commands have their own swipe data.  Do not involve the
    // State Tracker memo rollback here.
    const relSwipeResult = settings.npcRelationshipBars
        ? applyRelationshipSwipeRollback(lastAiMsg, settings)
        : { anyChanged: false };
    await maybeRollbackAgentsForSwipe(lastAiMsg);
    if (relSwipeResult.anyChanged) persistRelationshipCommandChanges(ctx, settings);
    return;

    /*

    const triggerUIUpdate = () => {
        if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
        void saveSettings();
        refreshRelationshipBarsDOM(settings);
        // Force a synchronous chat-state snapshot so relationship deltas and memo
        // changes are not lost if the user closes the page before the debounce fires.
        // Use the campaign store's accepted immutable chat id — never ctx.chatId
        // directly, which can be stale during MESSAGE_SWIPED/EDITED events and would
        // snapshot the wrong chat's state (the original cross-chat leakage bug).
        if (settings.chatLinkEnabled) {
            const chatId = getActiveChatId();
            if (chatId) saveChatState(chatId);
        }
    };

    const triggerStateOnlyUIUpdate = () => {
        if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
        void saveSettings();
        if (settings.chatLinkEnabled) {
            const chatId = getActiveChatId();
            if (chatId) saveChatState(chatId);
        }
    };

    // If Relationship Bars are disabled, we only handle State Tracker swipe updates
    console.log('[RPG Tracker] Relationship swipe handler: bars enabled:', !!settings.npcRelationshipBars);
    if (!settings.npcRelationshipBars) {
        await maybeRollbackAgentsForSwipe(lastAiMsg);
        if (anyStateChanged) {
            triggerStateOnlyUIUpdate();
        }
        // Save the active swipe marker (relationship uses rpgActiveSwipe; memo uses rpgMemoActiveSwipe)
        lastAiMsg.extra = lastAiMsg.extra || {};
        lastAiMsg.extra.rpgActiveSwipe = lastAiMsg.swipe_id ?? 0;
        lastAiMsg.extra.rpgMemoActiveSwipe = lastAiMsg.swipe_id ?? 0;
        return;
    }

    console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: Found AI message (index ' + chat.indexOf(lastAiMsg) + ') with text length:', lastAiMsg.mes?.length);

    // --- 2. RELATIONSHIP SWIPE ROLLBACK & RESTORE ---
    const relSwipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    anyChanged = relSwipeResult.anyChanged;
    if (relSwipeResult.bailEarly) {
        await maybeRollbackAgentsForSwipe(lastAiMsg);
        if (anyChanged || anyStateChanged) triggerUIUpdate();
        return;
    }

    // --- 2b. LOREBOOK AGENT "RUN EVERY" SWIPE ROLLBACK ---
    await maybeRollbackAgentsForSwipe(lastAiMsg);

    // Relationship deltas are now received from the State Tracker as structured
    // commands. Never inspect narrator prose here.
    if (anyChanged || anyStateChanged) triggerUIUpdate();
    return;

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    const text = cleanMessageContent(lastAiMsg);
    console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: Cleaned text length:', text?.length);
    if (!text) {
        if (anyChanged) triggerUIUpdate();
        return;
    }

    // The narrator regex parser was removed. The State Tracker now emits
    // [RELATIONS] lines, which are parsed by relationship-commands.js.
    let match;
    const matches = [];

    while (false) {
        const rawStr = match[0];
        const field = match[1].toLowerCase();
        const name = match[2].trim();
        const delta = parseInt(match[3], 10);
        console.log(`[RPG Tracker] parseAndApplyNarrativeRelTags: regex matched raw: "${rawStr}" -> field:${field}, name:"${name}", delta:${delta}`);
        if (name && !isNaN(delta) && delta !== 0) {
            matches.push({ rawStr, field, name, delta });
        }
    }

    if (!matches.length) {
        console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: No valid relationship tags found in text.');
        if (anyChanged) triggerUIUpdate();
        return;
    }

    console.log(`[RPG Tracker] Scanning text for relationships... Found ${matches.length} valid matches in swipe ${swipeId}.`);

    // --- 3. DEDUPLICATION AND APPLICATION ---
    for (const m of matches) {
        if (lastAiMsg.extra.rpgProcessedTags[swipeId].includes(m.rawStr)) {
            console.log(`[RPG Tracker] Skipping already processed tag in this swipe: ${m.rawStr}`);
            continue;
        }

        const resolvedId = await fuzzyResolveNpcName(m.name);
        if (!resolvedId) {
            console.warn(`[RPG Tracker] Narrative rel: could not resolve NPC name "${m.name}"`);
            continue;
        }

        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) {
            settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };
        }

        const prev = settings.npcRelationshipValues[resolvedId][m.field] ?? 0;
        const newVal = clampRelationshipValue(prev + m.delta, relMax);
        const actualAppliedDelta = newVal - prev;
        settings.npcRelationshipValues[resolvedId][m.field] = newVal;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({ 
            timestamp: logTimestamp, field: m.field, delta: m.delta, newValue: newVal, source: 'narrative' 
        });
        
        if (settings.npcRelationshipLog[resolvedId].length > 50) {
            settings.npcRelationshipLog[resolvedId].length = 50;
        }

        const sign = m.delta > 0 ? '+' : '';
        const icon = m.field === 'friendship' ? '🤝' : '💗';
        const label = m.field === 'friendship' ? 'Friendship' : 'Affection';
        // @ts-ignore
        if (typeof toastr !== 'undefined' && settings.npcRelationshipToast !== false) toastr.info(`${icon} ${m.name}: ${sign}${m.delta} ${label}`, 'Relationship', { timeOut: 3500, positionClass: 'toast-bottom-right' });
        
        console.log(`[RPG Tracker] Narrative rel applied: ${m.name} → ${resolvedId} | ${m.field} ${sign}${m.delta} → ${newVal} (Actual applied: ${actualAppliedDelta})`);

        // Save rollback data for future swipes
        lastAiMsg.extra.rpgRollbackData[swipeId].push({
            npcId: resolvedId,
            field: m.field,
            actualAppliedDelta: actualAppliedDelta,
            expectedValue: newVal,
            logTimestamp: logTimestamp
        });

        // Mark this specific tag string as processed in the message metadata for THIS swipe
        lastAiMsg.extra.rpgProcessedTags[swipeId].push(m.rawStr);
        anyChanged = true;
    }

    if (anyChanged) {
        triggerUIUpdate();
        void saveSettings();
    }
    */
}


/**
 * Original narrator annotation path: parse relationship deltas directly from
 * the newest AI message and apply them to the code-owned NPC relationship data.
 */
async function applyNarrativeRelationshipRegex(lastAiMsg, settings, ctx) {
    const swipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    if (swipeResult.bailEarly) {
        if (swipeResult.anyChanged) persistRelationshipCommandChanges(ctx, settings);
        return;
    }

    const text = cleanMessageContent(lastAiMsg);
    if (!text) return;

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    const relRegex = /\*?\(\s*(friendship|affection)\s*:\s*(.+?)\s+([+-]?\d+)[^)]*\)\*?/gi;
    let match;
    let anyChanged = swipeResult.anyChanged;

    while ((match = relRegex.exec(text)) !== null) {
        const field = match[1].toLowerCase();
        const npc = match[2].trim();
        const delta = parseInt(match[3], 10);
        const rawTag = match[0];
        if (!npc || !Number.isFinite(delta) || delta === 0) continue;
        if (lastAiMsg.extra.rpgProcessedTags[swipeId].includes(rawTag)) continue;

        const resolvedId = await fuzzyResolveNpcName(npc);
        if (!resolvedId) continue;
        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };

        const previousValue = settings.npcRelationshipValues[resolvedId][field] ?? 0;
        const newValue = clampRelationshipValue(previousValue + delta, relMax);
        const actualAppliedDelta = newValue - previousValue;
        settings.npcRelationshipValues[resolvedId][field] = newValue;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({ timestamp: logTimestamp, field, delta, newValue, source: 'narrative' });
        if (settings.npcRelationshipLog[resolvedId].length > 50) settings.npcRelationshipLog[resolvedId].length = 50;

        lastAiMsg.extra.rpgRollbackData[swipeId].push({ npcId: resolvedId, field, actualAppliedDelta, expectedValue: newValue, logTimestamp });
        lastAiMsg.extra.rpgProcessedTags[swipeId].push(rawTag);

        if (settings.npcRelationshipToast !== false) {
            showRelationshipFloatFeedback({ npc, field, delta });
        }
        anyChanged = true;
    }

    if (anyChanged) persistRelationshipCommandChanges(ctx, settings);
}

/**
 * Applies the temporary relationship commands emitted by the State Tracker.
 * Commands are not stored; only the existing relationship value rollback record is.
 * @param {Array<{type: string, npc: string, field: 'friendship'|'affection', delta: number}>} commands
 */
export async function applyStateTrackerRelationshipCommands(commands, options = {}) {
    if (!Array.isArray(commands) || !commands.length) return { applied: false, status: 'empty' };

    const passChatId = options.passChatId ?? runtimeState.currentChatId;
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
        return { applied: false, status: 'chat_changed' };
    }

    const settings = getSettings();
    if (!settings.npcRelationshipBars) return { applied: false, status: 'disabled' };
    const ctx = SillyTavern.getContext();
    const lastAiMsg = [...(ctx.chat || [])].reverse().find(message => !message.is_user && !message.is_system);
    if (!lastAiMsg) return { applied: false, status: 'no_message' };

    const swipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    if (swipeResult.bailEarly) {
        if (swipeResult.anyChanged) {
            if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
                return { applied: false, status: 'chat_changed' };
            }
            persistRelationshipCommandChanges(ctx, settings, passChatId);
        }
        return { applied: swipeResult.anyChanged, status: swipeResult.anyChanged ? 'ok' : 'bail' };
    }

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    let anyChanged = swipeResult.anyChanged;

    for (const command of commands) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        const resolvedId = command.npc.includes('::') ? command.npc : await fuzzyResolveNpcName(command.npc);
        // fuzzyResolve awaits the lorebook manifest — a chat switch can project
        // another partition into the shared settings object during that gap.
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        if (!resolvedId) {
            console.warn(`[RPG Tracker] State Tracker relationship command could not resolve NPC "${command.npc}".`);
            continue;
        }

        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };

        const previousValue = settings.npcRelationshipValues[resolvedId][command.field] ?? 0;
        const newValue = clampRelationshipValue(previousValue + command.delta, relMax);
        const actualAppliedDelta = newValue - previousValue;
        settings.npcRelationshipValues[resolvedId][command.field] = newValue;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({
            timestamp: logTimestamp,
            field: command.field,
            delta: command.delta,
            newValue,
            source: 'state_tracker',
        });
        if (settings.npcRelationshipLog[resolvedId].length > 50) settings.npcRelationshipLog[resolvedId].length = 50;

        lastAiMsg.extra = lastAiMsg.extra || {};
        lastAiMsg.extra.rpgRollbackData = lastAiMsg.extra.rpgRollbackData || {};
        if (!Array.isArray(lastAiMsg.extra.rpgRollbackData[swipeId])) {
            lastAiMsg.extra.rpgRollbackData[swipeId] = [];
        }
        lastAiMsg.extra.rpgRollbackData[swipeId].push({
            npcId: resolvedId,
            field: command.field,
            actualAppliedDelta,
            expectedValue: newValue,
            logTimestamp,
        });
        if (settings.npcRelationshipToast !== false) {
            showRelationshipFloatFeedback({ npc: command.npc, field: command.field, delta: command.delta });
        }
        anyChanged = true;
    }

    if (anyChanged) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        persistRelationshipCommandChanges(ctx, settings, passChatId);
    }
    return { applied: anyChanged, status: anyChanged ? 'ok' : 'noop' };
}

function persistRelationshipCommandChanges(ctx, settings, passChatId = null) {
    if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
    persistRelationshipState(passChatId || getActiveChatId());
    refreshRelationshipBarsDOM(settings);
}


/**
 * Lightweight bar-only DOM refresh. Finds every `.rt-npc-card[data-entry-id]` in the
 * Campaign Records panel and surgically re-renders its relationship bar widths and
 * value labels without triggering a full `getLorebookManifest()` reload.
 * Falls back to the full manifest refresh if no cards exist yet.
 */
function refreshRelationshipBarsDOM(settings) {
    if (!settings.npcRelationshipBars) return;

    const relMax = getNpcRelationshipMax(settings);
    const relVals = settings.npcRelationshipValues || {};
    const logData = settings.npcRelationshipLog || {};

    const updateCompactRelColor = (value, type) => {
        const clamped = clampRelationshipValue(value, relMax);
        if (type === 'friendship') {
            return clamped > 0 ? '#4ade80' : clamped < 0 ? '#ef4444' : 'rgba(255,255,255,0.45)';
        }
        return clamped > 0 ? '#f472b6' : clamped < 0 ? '#a855f7' : 'rgba(255,255,255,0.45)';
    };

    // Compact NPC list rows (portraits-off view)
    for (const container of document.querySelectorAll('.rt-agent-entry-rel-stats[data-entry-id]')) {
        const entryId = container.dataset.entryId;
        if (!entryId) continue;
        const rel = relVals[entryId] || { friendship: 0, affection: 0 };
        for (const type of ['friendship', 'affection']) {
            const span = container.querySelector(`.rt-agent-entry-rel-${type}`);
            if (!span) continue;
            const value = clampRelationshipValue(rel[type] ?? 0, relMax);
            span.style.color = updateCompactRelColor(value, type);
            span.textContent = `${type === 'friendship' ? '🤝' : '💗'}${value > 0 ? '+' : ''}${value}`;
        }
    }

    const cards = document.querySelectorAll('.rt-npc-card[data-entry-id]');
    if (!cards.length) {
        if (!document.querySelector('.rt-agent-entry-rel-stats[data-entry-id]')) void runtimeState.refreshAgentManifest();
        return;
    }

    for (const card of cards) {
        const entryId = card.dataset.entryId;
        if (!entryId) continue;
        
        const rel = relVals[entryId];
        if (!rel) continue;

        const barsContainer = card.querySelector('.rt-npc-bars');
        if (!barsContainer) continue;

        const barRows = barsContainer.querySelectorAll('.rt-npc-bar-row');
        const types = ['friendship', 'affection'];

        for (let i = 0; i < barRows.length && i < types.length; i++) {
            const type = types[i];
            const value = clampRelationshipValue(rel[type] ?? 0, relMax);
            const pct = relationshipBarPct(value, relMax);
            const isPositive = value >= 0;

            // Update fill bar width + classes + inline style overrides
            const fill = barRows[i].querySelector('.rt-npc-bar-fill');
            if (fill) {
                const bgBarColor = isPositive 
                    ? (type === 'friendship' ? '#4ade80' : '#f472b6')
                    : (type === 'friendship' ? '#ef4444' : '#a855f7');

                fill.style.width = `${pct}%`;
                fill.style.left = isPositive ? '50%' : 'auto';
                fill.style.right = isPositive ? 'auto' : '50%';
                fill.style.background = bgBarColor;
                fill.className = `rt-npc-bar-fill ${type}-${isPositive ? 'pos' : 'neg'} ${isPositive ? 'positive' : 'negative'}`;
            }

            // Update value label
            const valSpan = barRows[i].querySelector('.rt-npc-bar-value');
            if (valSpan) {
                const valClass = type === 'friendship'
                    ? (value > 0 ? 'val-positive' : value < 0 ? 'val-negative' : 'val-zero')
                    : (value > 0 ? 'val-affection-positive' : value < 0 ? 'val-affection-negative' : 'val-zero');
                
                // Rebuild badge from log
                const log = (logData[entryId] || []).find(e => e.field === type);
                // (User requested hiding the visual badge, so we comment this out while keeping log logic intact)
                let badgeHtml = ''; /*
                if (log) {
                    const badgeColor = log.source === 'manual' ? 'rgba(180,180,180,0.7)' : (log.delta > 0 ? '#4ade80' : '#ef4444');
                    const sign = log.delta > 0 ? '+' : '';
                    const label = log.source === 'manual' ? '✋' : '🤖';
                    badgeHtml = `<span style="font-size:9px;font-weight:bold;color:${badgeColor};margin-left:4px;opacity:0.85;" title="${label} last change: ${sign}${log.delta}">${sign}${log.delta}</span>`;
                } */

                valSpan.className = `rt-npc-bar-value ${valClass}`;
                valSpan.innerHTML = `${value > 0 ? '+' : ''}${value}${badgeHtml}`;
            }

            // Update tier badge (compact, intensity-scaled color) if present
            const tierBadge = card.querySelector(`.rt-npc-tier-badge.${type}`);
            if (tierBadge) applyRelTierBadgeElement(tierBadge, type, value, relMax);
        }
    }
}

// ── Narrative collector ────────────────────────────────────────────────────────

/**
 * Collects AI narrative blocks from the chat array.
 * @param {any[]} chat
 * @param {number} limit  -1 = all since last user message; N = collect N blocks
 */
export function getNarrativeBlocks(chat, limit = -1, includeHidden = false) {
    if (!chat || chat.length === 0) return "";
    let narrativeBlocks = [];
    let foundCount = 0;

    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (limit === -1 && msg.is_user) break;
        if (limit !== -1 && foundCount >= limit) break;
        if (msg.is_system) continue;
        if (!includeHidden && /** @type {any} */ (msg).is_hidden) continue;

        if (msg.extra?.['summary'] || msg.extra?.['is_summary'] || msg.extra?.['summary_data']) continue;

        const mes = cleanMessageContent(msg);
        if (!mes) continue;
        if (mes.startsWith('[Summary') || mes.startsWith('(Summary') || mes.includes('Summary of past events:')) continue;

        if (mes) { narrativeBlocks.unshift(mes); foundCount++; }
    }
    return narrativeBlocks.join('\n\n');
}

// ── Manual-pass scheduler internals ────────────────────────────────────────────

/** Tracks the type of the last started generation. */
let _lastGenerationType = null;

export let _rpgIsGenerating = false;

/** Last run-every tick decision (for scheduler debug snapshot). */
let _lastTickDecision = null;

/** In-memory counter: how many generations have fired since the agent last ran. Resets on chat change. */
let _routerAutoTick = 0;
/** Independent cadence counter for the Map Updater. */
let _mapUpdaterAutoTick = 0;

/** @returns {object} Live scheduler internals for debug snapshot. */
export function getRouterSchedulerInternals() {
    return {
        routerAutoTick: _routerAutoTick,
        mapUpdaterAutoTick: _mapUpdaterAutoTick,
        stateTrackerAutoTick: _stateTrackerAutoTick,
        lastGenerationType: _lastGenerationType,
        isGenerating: _rpgIsGenerating,
        pendingKeywordCount: _pendingKeywordTriggered.length,
        lastTickDecision: _lastTickDecision,
    };
}

function setRouterAutoTick(value, reason, meta = {}) {
    const tickBefore = _routerAutoTick;
    _routerAutoTick = value;
    recordSchedulerEvent('router_tick_set', { tickBefore, tickAfter: value, reason, ...meta });
}

function setMapUpdaterAutoTick(value, reason, meta = {}) {
    const tickBefore = _mapUpdaterAutoTick;
    _mapUpdaterAutoTick = value;
    recordSchedulerEvent('map_updater_tick_set', { tickBefore, tickAfter: value, reason, ...meta });
}

/** In-memory counter: how many generations have fired since the state tracker last ran. */
let _stateTrackerAutoTick = 0;

/**
 * Accumulates keyword-triggered entry IDs across throttled generations so the
 * agent receives the full set (not just the current turn) when it finally fires.
 * Reset whenever the agent runs or the chat changes.
 */
let _pendingKeywordTriggered = [];

/** Call this whenever the active chat changes so the interval counter and accumulator restart.
 * @param {boolean} [clearKeywordPool] - Pass true only when actually switching to a different chat.
 */
export function resetRouterTick(clearKeywordPool = false) {
    const prevTick = _routerAutoTick;
    _routerAutoTick = 0;
    _mapUpdaterAutoTick = 0;
    _stateTrackerAutoTick = 0;
    _pendingKeywordTriggered = [];
    _lastTickDecision = null;
    recordSchedulerEvent('router_tick_reset', {
        tickBefore: prevTick,
        tickAfter: 0,
        reason: 'chat_change',
        clearKeywordPool,
    });
    // Keyword-activated entries are transient (they expire when the keyword leaves the scan window).
    // Only clear on a real chat change, not on same-chat reloads (swipe, regenerate).
    if (clearKeywordPool) {
        const s = getSettings();
        if (s.keywordActivatedKeys?.length) {
            s.keywordActivatedKeys = [];
        }
        // Reset the "since last run" watermark so the next auto-pass on the new chat
        // doesn't incorrectly skip content using the old chat's position.
        s.routerLastRunChatLength = 0;
        s.mapUpdaterLastRunChatLength = 0;
    }
}

/** Returns how many auto-generations have fired since the Lorebook Agent last ran. */
export function getRouterTick() { return _routerAutoTick; }

/** Returns how many auto-generations have fired since the Map Updater last ran. */
export function getMapUpdaterTick() { return _mapUpdaterAutoTick; }

/** Reset the auto-run throttle counter (e.g. after a manual agent pass). */
export function resetRouterAutoTick(reason = 'manual') {
    const prev = _routerAutoTick;
    _routerAutoTick = 0;
    recordSchedulerEvent('router_tick_reset', { tickBefore: prev, tickAfter: 0, reason });
}

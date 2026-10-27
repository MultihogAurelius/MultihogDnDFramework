import { isTrackerBusy } from '../../multihog/runtime-status.js';
/**
 * narrative-hooks.js — Multihog D&D Framework
 * RNG engine, dice tools, swipe/relationship handlers, and narrative collector.
 * Server-owned generation owns prompt composition and post-turn agent cadence.
 *
 * Imports: state-manager.js
 * Imported by: index.js (registration)
 */

import { getSettings } from './state-manager.js';
import { cleanMessageContent } from './memo-processor.js';
import { saveSceneToLorebook, isRouterRunning } from './router.js';
import { captureLorebookTask } from '../../multihog/lorebook-actions.js';
import { stopUpdaterTask as stopMapUpdaterPass } from '../../chat-submission-service.js';
import { stopMapEvolutionPass } from './map-evolution.js';
import { recordSchedulerEvent } from './swipe-scheduler-debug.js';
import { runtimeState } from './src/app/runtime-state.js';
import { runManualTracker } from '../../multihog/tracker-actions.js';
import { isPercentFormula, resolveDiceCompare } from './src/state/dice-compare.js';
import { isLorebookAgentRuntimeActive, isLocationMappingEnabled } from './src/state/section-enabled.js';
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

/** Abort manual map work and clear immersion when Persistent Maps is off. */
export function syncLocationMappingRuntime() {
    if (isLocationMappingEnabled(getSettings())) return;
    stopMapUpdaterPass();
    stopMapEvolutionPass();
    if (runtimeState.hasActiveDungeonMap) {
        runtimeState.hasActiveDungeonMap = false;
        runtimeState.syncAgentImmersionUi();
        void runtimeState.refreshImmersionView();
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

            if (!quiet && typeof toastr !== 'undefined') {
                toastr.info(
                    manualPrompt ? 'Running Lorebook Agent with specific command...' : 'Starting Lorebook Agent pass...',
                    'Lorebook Agent',
                );
            }
            const result = await captureLorebookTask({ notifyError: () => {} }).run({
                mode: manualPrompt ? 'direct' : 'update', instruction: manualPrompt || '', lookback,
            });
            return result.success ? 'Lorebook Agent task completed.'
                : result.message || 'Lorebook Agent task did not complete.';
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
            if (isTrackerBusy()) {
                return 'State Tracker is already running.';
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
            const result = await runManualTracker({ mode: isFullAudit ? 'audit' : 'update', lookback: customLookbackN });
            return result.message;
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

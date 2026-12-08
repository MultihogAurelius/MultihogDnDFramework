import { isTrackerBusy, readRuntimeStatus } from '../../multihog/runtime-status.js';
import { chat } from '../../../script.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../slash-commands/SlashCommandArgument.js';
import { readDicePolicy, readLoreCommandPolicy } from '../../multihog/narrative-policy.js';
import { runManualDiceRoll } from '../../multihog/manual-dice.js';
import { readLocationMappingPreferences } from '../../multihog/campaign-records-view.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
/**
 * narrative-hooks.js — Multihog D&D Framework
 * RNG engine, dice tools, swipe/relationship handlers, and narrative collector.
 * Server-owned generation owns prompt composition and post-turn agent cadence.
 *
 * Imports: state-manager.js
 * Imported by: index.js (registration)
 */

import { cleanMessageContent, computeDelta, deduplicateMemo, mergeTrackerMemo, reconcileTrackerMemo } from './memo-processor.js';
import { parseMemoBlocks } from './renderer.js';
import { commitCampaignValues, flushStateSaves, readStateComponent } from './src/state/sqlite-state-store.js';
import { saveSceneToLorebook, isRouterRunning } from './router.js';
import { captureLorebookTask } from '../../multihog/lorebook-actions.js';
import { stopUpdaterTask as stopMapUpdaterPass } from '../../chat-submission-service.js';
import { stopMapEvolutionPass } from './map-evolution.js';
import { hasActiveDungeonMap, resetSceneView, syncAgentImmersionUi, refreshImmersionView } from './src/ui/panel/panel-scene-view.js';
import { runManualTracker } from '../../multihog/tracker-actions.js';
import { isPercentFormula, resolveDiceCompare } from './src/state/dice-compare.js';
import { isLorebookAgentRuntimeActive, isLocationMappingEnabled } from './src/state/section-enabled.js';
export { isPercentFormula, resolveDiceCompare };

// Manual commands use the same bounded dice grammar as the server tool service.
export function getDiceCommandName() { return 'roll'; }
export function getDiceCommandAliases() { return ['r']; }
export async function doDiceRoll(customDiceFormula, quiet = false) {
    return runManualDiceRoll(customDiceFormula, quiet);
}

// ── Tool & slash command registration ─────────────────────────────────────────

/** Abort manual map work and clear immersion when Persistent Maps is off. */
export function syncLocationMappingRuntime() {
    if (isLocationMappingEnabled(readLocationMappingPreferences())) return;
    stopMapUpdaterPass();
    stopMapEvolutionPass();
    if (hasActiveDungeonMap()) {
        resetSceneView();
        syncAgentImmersionUi();
        void refreshImmersionView();
    }
}

export function registerDiceSlashCommand() {

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: getDiceCommandName(),
        aliases: getDiceCommandAliases(),
        callback: async (args, value) => {
            const quiet = String(args.quiet) === 'true';
            const s = readDicePolicy();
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
            const settings = readLoreCommandPolicy();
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
                if (lookback === null) lookback = settings.routerDirectLookback;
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
            const settings = readRuntimeStatus();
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


    registerMemoSlashCommands();
}

function registerMemoSlashCommands() {
    const blockArgument = SlashCommandNamedArgument.fromProps({
        name: 'block',
        description: 'Memo block name, such as TIME or BENCHED PARTY',
        typeList: [ARGUMENT_TYPE.STRING],
    });
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'get-state-memo',
        callback: (args, value) => {
            const { state, chatId } = getChatIdentity();
            if (state !== 'loaded' || !chatId) return '';
            const tracker = readStateComponent('tracker', { chatId, fields: ['currentMemo'] });
            if (tracker.scopeId !== chatId) return '';
            const memo = String(tracker.value.currentMemo || '').trim();
            const block = String(args.block ?? value ?? '').trim().toUpperCase();
            if (!block) return memo;
            const blocks = parseMemoBlocks(deduplicateMemo(memo));
            if (!Object.hasOwn(blocks, block)) return '';
            return args.block == null ? `[${block}]\n${blocks[block]}\n[/${block}]` : blocks[block];
        },
        helpString: 'Get the live Tracker memo or a tagged section. With block=, return only the section contents.',
        returns: 'memo text',
        namedArgumentList: [blockArgument],
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: 'Optional block name to return with its tags',
            typeList: [ARGUMENT_TYPE.STRING],
        })],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'set-state-memo',
        callback: async (args, value) => {
            const { state, chatId } = getChatIdentity();
            const signal = getChatViewSignal();
            const content = String(value ?? '').trim();
            const block = String(args.block ?? '').trim().toUpperCase();
            if (!content) return 'Enter a memo or block content to save.';
            if (content.length > 8 * 1024 * 1024) throw new RangeError('The memo is too large.');
            if (block && (/[[\]/\r\n]/.test(block) || content.toUpperCase().includes(`[/${block}]`))) {
                throw new Error('Use a valid block name and provide its contents without the closing tag.');
            }
            if (state !== 'loaded' || !chatId) return 'Open a campaign before editing its memo.';
            await flushStateSaves();
            if (signal.aborted || getChatIdentity().chatId !== chatId) return 'The campaign changed before the memo could be updated.';
            const tracker = readStateComponent('tracker', { chatId, fields: ['currentMemo', 'quests', 'combatDefeatedUi'] });
            const config = readStateComponent('campaign-config', { chatId, fields: ['modules', 'syspromptModules'] });
            if (tracker.scopeId !== chatId || config.scopeId !== chatId) throw new Error('The memo campaign is not loaded.');
            const currentMemo = tracker.value.currentMemo || '';
            const edited = block
                ? mergeTrackerMemo(currentMemo, `[${block}]\n${content}\n[/${block}]`, {
                    modules: config.value.modules, combatDefeatedUi: tracker.value.combatDefeatedUi,
                })
                : { memo: deduplicateMemo(content) };
            const { memo, quests } = reconcileTrackerMemo(edited.memo, tracker.value.quests || [],
                { questsFrustration: Boolean(config.value.syspromptModules?.questsFrustration) });
            if (memo === currentMemo && JSON.stringify(quests) === JSON.stringify(tracker.value.quests || [])
                && (!block || JSON.stringify(edited.combatDefeatedUi) === JSON.stringify(tracker.value.combatDefeatedUi || []))) {
                return 'No changes were made.';
            }
            const changes = { currentMemo: memo, quests, lastDelta: computeDelta(currentMemo, memo) };
            if (block) changes.combatDefeatedUi = edited.combatDefeatedUi;
            await commitCampaignValues(changes, { chatId, component: 'tracker', expectedRevision: tracker.revision });
            return 'State memo updated.';
        },
        helpString: 'Set the live Tracker memo. Use block= to update one section. Escape pipe characters in the text.',
        returns: 'status message',
        namedArgumentList: [blockArgument],
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: 'Memo or block content',
            isRequired: true,
            typeList: [ARGUMENT_TYPE.STRING],
        })],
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

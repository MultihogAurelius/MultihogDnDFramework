/**
 * First-party Narrator prompt composer.
 *
 * Builds named contributions from a committed prompt snapshot, then turns them
 * into OpenAI-style messages. Contribution order is deterministic; RNG queues
 * are frozen into the snapshot so retries replay the same dice.
 */

import { buildCyoaModeBlock, STATE_MEMO_INJECT_PREAMBLE } from '../extensions/multihog/constants.js';
import { stripSupersededChoicesFromChatPrompt } from '../extensions/multihog/src/features/cyoa-prompt-history.js';
import {
    buildDungeonRealityInjection,
    buildMappedSitesInjection,
    findLatestDungeonLocation,
    resolveActiveDungeonSite,
} from '../extensions/multihog/dungeon-reality.js';
import { buildNarrativeModeTags, hasInjectableNarrativePacing } from '../extensions/multihog/src/state/narrative-pacing.js';
import {
    isCyoaEnabled,
    isLocationMappingEnabled,
    isLorebookAgentRuntimeActive,
} from '../extensions/multihog/src/state/section-enabled.js';
import { MULTIHOG_COMPONENTS } from './schema-registry.js';
import { resolvePromptSettings } from './managed-main.js';
import { ALL_TOOLS_COMBAT_SECTION, ALL_TOOLS_RNG_SECTION } from './prompt-sections.js';
import { RNG_DEFAULTS } from './rng-configuration-contract.js';
import { scenarioContext } from './scenario-context.js';
import { LEGACY_PROMPT_IDS, legacyPromptContributions } from './sillytavern-legacy-prompts.js';

export const RNG_QUEUE_LEN = 12;
export const RNG_QUEUE_VERSION = 'v7.0';
export const RNG_QUEUE_TAG_D20 = `[RNG_QUEUE ${RNG_QUEUE_VERSION}]`;
export const RNG_QUEUE_TAG_D100 = `[RNG_QUEUE_d100 ${RNG_QUEUE_VERSION}]`;

export const SYSTEM_CONTRIBUTION_KINDS = Object.freeze([
    'managed-main', 'character', 'scenario-context', 'persona',
]);
export const POST_HISTORY_CONTRIBUTION_KINDS = Object.freeze(['jailbreak']);
export const USER_CORE_CONTRIBUTION_KINDS = Object.freeze([
    'player-character', 'npc-relations', 'narrative-pacing', 'cyoa', 'rng',
    'memo', 'quests', 'footer-reminder', 'maps', 'lore', 'world-progression',
]);

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function componentValue(snapshot, name) {
    return asObject(asObject(snapshot.components?.[name]).value);
}

function resolveCyoa(settings) {
    const resolved = resolvePromptSettings({ enabled: settings.enabled, syspromptModules: settings.syspromptModules,
        cyoaConfig: settings.cyoaConfig, syspromptSnippetDatabase: settings.syspromptSnippetDatabase, setup: settings.setup });
    if (!Object.hasOwn(settings, 'syspromptSnippetDatabase') && settings.customSyspromptLibrary) {
        resolved.customSyspromptLibrary = settings.customSyspromptLibrary;
    }
    return resolved;
}

export function mergeSnapshotSettings(snapshot) {
    const settings = {
        ...RNG_DEFAULTS,
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.GLOBAL_CONFIG),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.TRACKER),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.SCHEDULER),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.MAP),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.VISUAL),
        ...componentValue(snapshot, MULTIHOG_COMPONENTS.COMPANION),
    };
    const lore = asObject(snapshot.lore);
    if (lore.activeRouterKeys) settings.activeRouterKeys = lore.activeRouterKeys;
    if (lore.activeWorldKeys) settings.activeWorldKeys = lore.activeWorldKeys;
    if (lore.keywordActivatedKeys) settings.keywordActivatedKeys = lore.keywordActivatedKeys;
    return settings;
}

export function expandPromptMacros(value, snapshot) {
    const persona = asObject(snapshot.persona);
    const character = asObject(snapshot.character);
    const user = text(snapshot.player ? snapshot.player.name : persona.name) || 'User';
    const char = text(character.name) || 'Narrator';
    return String(value ?? '').split('{{user}}').join(user).split('{{char}}').join(char);
}

export function memoForPrompt(memo) {
    return String(memo || '')
        .replace(/\[QUESTS\][\s\S]*?\[\/QUESTS\]/gi, '')
        .replace(/\(\([^)]*\)\)/g, '')
        .replace(/ {2,}/g, ' ')
        .trim();
}

function isCombatActive(memo) {
    return /\[COMBAT\][\s\S]*?\[\/COMBAT\]/i.test(String(memo || ''));
}

function relationshipMax(settings) {
    const n = Number(settings.npcRelationshipMax ?? settings.npcRelationshipMaxDefault ?? 150);
    return Number.isFinite(n) ? Math.max(10, Math.min(10000, Math.round(n))) : 150;
}

function friendshipTier(value, max) {
    const v = Math.max(-max, Math.min(max, Math.round(Number(value) || 0)));
    if (v <= -0.85 * max) return { label: 'HOSTILE', hint: 'open contempt, refuses cooperation, may sabotage or attack' };
    if (v <= -0.45 * max) return { label: 'UNFRIENDLY/COLD', hint: 'curt and guarded, answers with bare minimum' };
    if (v <= -0.03 * max) return { label: 'WARY/UNEASY', hint: 'polite but distant' };
    if (v <= 0.03 * max) return { label: 'NEUTRAL/ACQUAINTANCE', hint: 'civil and transactional' };
    if (v <= 0.45 * max) return { label: 'FRIENDLY', hint: 'genuine warmth, willing to help when asked' };
    if (v <= 0.85 * max) return { label: 'CLOSE FRIEND', hint: 'deep trust, proactive help' };
    return { label: 'BONDED/FAMILY', hint: 'unbreakable loyalty' };
}

function affectionTier(value, max) {
    const v = Math.max(-max, Math.min(max, Math.round(Number(value) || 0)));
    if (v <= -0.85 * max) return { label: 'REVULSION', hint: 'finds your presence repulsive' };
    if (v <= -0.45 * max) return { label: 'AVERSION', hint: 'clearly uninterested' };
    if (v <= -0.03 * max) return { label: 'INDIFFERENT/UNINTERESTED', hint: 'no romantic spark' };
    if (v <= 0.03 * max) return { label: 'NEUTRAL/NO AFFECTION', hint: 'no romantic attachment' };
    if (v <= 0.45 * max) return { label: 'INTERESTED', hint: 'responds warmly to compliments' };
    if (v <= 0.85 * max) return { label: 'SMITTEN/INFATUATED', hint: 'cannot hide feelings' };
    return { label: 'DEEPLY IN LOVE', hint: 'emotionally devoted' };
}

export function rollDie(sides, random = Math.random) {
    return 1 + Math.floor(random() * sides);
}

export function makeRngQueue(count, d100, random = Math.random) {
    const length = Number.isInteger(count) && count > 0 ? count : (d100 ? 30 : RNG_QUEUE_LEN);
    const queue = [];
    for (let index = 0; index < length; index++) {
        if (d100) queue.push({ d100: rollDie(100, random) });
        else {
            queue.push({
                d20: rollDie(20, random), d4: rollDie(4, random), d6: rollDie(6, random),
                d8: rollDie(8, random), d10: rollDie(10, random), d12: rollDie(12, random),
            });
        }
    }
    return queue;
}

export function buildRngBlock(queue, d100, turnId) {
    const lines = (queue || []).map((dice, index) => d100
        ? `${index + 1}: d100=${dice.d100}`
        : `${index + 1}: d20=${dice.d20} d4=${dice.d4} d6=${dice.d6} d8=${dice.d8} d10=${dice.d10} d12=${dice.d12}`);
    if (d100) {
        return `${RNG_QUEUE_TAG_D100}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE_d100]\n`;
    }
    return `${RNG_QUEUE_TAG_D20}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE]\n`;
}

function contribution(kind, content, extra = {}) {
    const body = text(content);
    if (!body) return null;
    return { kind, content: body, ...extra };
}

function chatPayloads(snapshot) {
    return (snapshot.chat?.messages || []).map(message => asObject(message.payload || message));
}

function loreEntries(snapshot) {
    return Array.isArray(snapshot.lore?.activeEntries) ? snapshot.lore.activeEntries : [];
}

function formatPlayerCharacter(player) {
    const pc = asObject(player);
    if (!text(pc.name) && !text(pc.bio)) return '';
    return `[PLAYER_CHARACTER]\nName: ${text(pc.name)}\n${text(pc.bio)}\n[/PLAYER_CHARACTER]`;
}

function formatRelations(settings, snapshot) {
    if (!settings.npcRelationshipBars) return '';
    const relVals = asObject(settings.npcRelationshipValues);
    const max = relationshipMax(settings);
    const lines = [];
    for (const entry of loreEntries(snapshot)) {
        if (String(entry.category || '').toUpperCase() !== 'NPC') continue;
        const id = String(entry.id || '');
        if (!relVals[id]) continue;
        const rel = asObject(relVals[id]);
        const name = text(entry.label) || id;
        const friendship = Number(rel.friendship) || 0;
        const affection = Number(rel.affection) || 0;
        const fTier = friendshipTier(friendship, max);
        const aTier = affectionTier(affection, max);
        lines.push(`${name}: Friendship ${friendship >= 0 ? '+' : ''}${friendship}, Affection ${affection >= 0 ? '+' : ''}${affection}\n  Friendship tier: ${fTier.label} ΓÇö ${fTier.hint}\n  Affection tier: ${aTier.label} ΓÇö ${aTier.hint}`);
    }
    const header = expandPromptMacros(
        `Current relationship standings between the protagonist and present NPCs. Both axes range from -${max} to +${max}. Let the tier descriptions below each NPC guide how they behave toward {{user}} this turn.`,
        snapshot,
    );
    return `[NPC_RELATIONS]\n${header}\n\n${lines.length ? lines.join('\n\n') : 'No established relationships yet.'}\n[/NPC_RELATIONS]`;
}

function formatLore(snapshot, settings) {
    const entries = loreEntries(snapshot);
    if (!entries.length) return '';
    const keywordIds = new Set((settings.keywordActivatedKeys || []).map(String));
    const worldIds = new Set((settings.activeWorldKeys || []).map(String));
    const keyword = [];
    const agent = [];
    const world = [];
    for (const entry of entries) {
        const id = String(entry.id || '');
        const body = [text(entry.label || entry.id), text(entry.content)].filter(Boolean).join('\n');
        if (!body) continue;
        if (worldIds.has(id) || id.startsWith('WORLD:')) world.push(body);
        else if (keywordIds.has(id)) keyword.push(body);
        else agent.push(body);
    }
    const parts = [];
    if (keyword.length) parts.push(`## ACTIVE LORE (KEYWORD)\n${keyword.join('\n\n')}`);
    if (agent.length) parts.push(`## ACTIVE LORE (AGENT)\n${agent.join('\n\n')}`);
    if (world.length) parts.push(`## WORLD PROGRESSION REPORTS\n${world.join('\n\n')}`);
    return parts.join('\n\n');
}

function formatMaps(snapshot, settings) {
    if (!isLocationMappingEnabled(settings)) return '';
    const sites = {
        ...asObject(asObject(settings.dungeonReality).sites),
        ...asObject(asObject(snapshot.lore).maps),
    };
    const chat = chatPayloads(snapshot);
    const currentLocation = findLatestDungeonLocation(chat);
    const parts = [buildMappedSitesInjection(sites)];
    const active = resolveActiveDungeonSite({ sites }, currentLocation);
    if (active) parts.push(buildDungeonRealityInjection(active, currentLocation));
    return parts.filter(Boolean).join('\n\n');
}

function formatQuests(memo) {
    const match = String(memo || '').match(/\[QUESTS\]([\s\S]*?)\[\/QUESTS\]/i);
    const body = text(match?.[1]);
    return body ? `[QUESTS]\n${body}\n[/QUESTS]` : '';
}

function footerReminder(settings, snapshot) {
    const library = Array.isArray(settings.customSyspromptLibrary) ? settings.customSyspromptLibrary : [];
    const override = library.find(item => item.origin === 'unlocked_base'
        && item.baseTag === 'end_of_output_footer'
        && item._chatSetupMember !== false);
    const enabled = override ? !!override.enabled : settings.syspromptModules?.end_of_output_footer !== false;
    if (!enabled) return '';
    const main = managedMain(snapshot, settings);
    const liveMatch = main.match(/<end_of_output_footer>([\s\S]*?)<\/end_of_output_footer>/i);
    let inner = text(liveMatch?.[1]);
    if (!inner) {
        inner = `ALWAYS end every output (even after tool chains) with:
*(Status: [HP]) | (XP: [current]/[next level]) | (Location: [Main, Sub, Sub-sub, etc])*
*Level [X] | [HH:MM AM/PM], Day [X]*`;
        if (settings.use24hTime) inner = inner.replace(/\[HH:MM AM\/PM\]/g, '[HH:MM] (24-hour clock, NO AM/PM)');
        if (settings.useDdMmYyFormat) inner = inner.replace(/Day\s+\[X\]/g, '[DD/MM/YYYY]');
    }
    const afterWith = inner.match(/\bwith\b\s*:?\s*([\s\S]*)/i);
    const format = text(afterWith?.[1]);
    if (!format) return '';
    const userCount = chatPayloads(snapshot).filter(message => message.is_user).length;
    if (userCount > 1) return '';
    return expandPromptMacros(`<end_of_output_footer>\nALWAYS end every output (even after tool chains) with:\n${format}\n</end_of_output_footer>`, snapshot);
}

function managedMain(snapshot, settings) {
    // An intentionally empty managed slot must not resurrect native/preset text.
    if (typeof snapshot.managedMain === 'string') return snapshot.managedMain;
    let content = text(asObject(asObject(snapshot.profile).config).systemPrompt)
        || text(snapshot.promptManager?.main)
        || (settings.customSysprompt ? text(settings.customSyspromptText) : '');
    if (settings.allToolsRng) {
        for (const [pattern, section] of [
            [/<rng_system>[\s\S]*?<\/rng_system>/i, ALL_TOOLS_RNG_SECTION],
            [/<combat>[\s\S]*?<\/combat>|(?:<combat_start>[\s\S]*?<\/combat_start>\s*)?<combat_flow>[\s\S]*?<\/combat_flow>/i, ALL_TOOLS_COMBAT_SECTION],
        ]) {
            content = pattern.test(content) ? content.replace(pattern, () => section) : [content, section].filter(Boolean).join('\n\n');
        }
    }
    return content;
}

/**
 * @param {object} snapshot
 * @param {{ random?: () => number, now?: number }} [options]
 */
export function composePromptContributions(snapshot, options = {}) {
    const source = asObject(snapshot);
    const settings = mergeSnapshotSettings(source);
    const enabled = settings.enabled !== false;
    const random = typeof options.random === 'function' ? options.random : Math.random;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const memo = source.components?.[MULTIHOG_COMPONENTS.TRACKER]?.value?.currentMemo
        ?? settings.currentMemo
        ?? '';
    const contributions = [];
    const add = (kind, content, extra) => {
        const item = contribution(kind, expandPromptMacros(content, source), extra);
        if (item) contributions.push(item);
    };

    add('managed-main', managedMain(source, settings));
    const legacySlots = new Set(source.promptManager?.legacyPrompts?.map(prompt => prompt.identifier));
    const scenario = source.chat?.metadata?.multihogScenario;
    if (typeof scenario?.context === 'string') {
        const context = scenarioContext(scenario);
        if (context) add('scenario-context', `## Initial Scenario / Lore\n${context}`);
    } else if (!legacySlots.has('charDescription')) {
        add('character', asObject(source.character).description);
    }
    if (!legacySlots.has('personaDescription')) add('persona', asObject(source.persona).description);
    add('jailbreak', source.promptManager?.jailbreak);
    const legacy = legacyPromptContributions(source, value => expandPromptMacros(value, source));
    contributions.push(...legacy);

    if (enabled) {
        const player = settings.playerCharacter;
        const bio = expandPromptMacros(text(player?.bio), source).trim();
        const bioInLegacyPrompt = bio && legacy.some(item => item.kind === 'personaDescription' && item.content === bio);
        add('player-character', formatPlayerCharacter(bioInLegacyPrompt ? { ...player, bio: '' } : player));
        add('npc-relations', formatRelations(settings, source));
    }
    if (enabled || hasInjectableNarrativePacing(settings.narrativePacing)) {
        add('narrative-pacing', buildNarrativeModeTags(settings.narrativePacing));
        const cyoa = resolveCyoa(settings);
        if (isCyoaEnabled(cyoa)) add('cyoa', buildCyoaModeBlock(cyoa.cyoaConfig));
    }
    const rng = {};
    if (enabled && !settings.allToolsRng && settings.rngEnabled && (!settings.diceFunctionTool || isCombatActive(memo))) {
        const rngParts = [];
        const frozen = asObject(source.rng);
        if (settings.rngQueueD20 !== false) {
            rng.d20 = Array.isArray(frozen.d20) ? frozen.d20 : makeRngQueue(RNG_QUEUE_LEN, false, random);
            rngParts.push(buildRngBlock(rng.d20, false, now));
        }
        if (settings.rngQueueD100) {
            rng.d100 = Array.isArray(frozen.d100) ? frozen.d100 : makeRngQueue(30, true, random);
            rngParts.push(buildRngBlock(rng.d100, true, now));
        }
        add('rng', rngParts.join('\n'));
    }
    if (enabled && memo) {
        add('memo', `${STATE_MEMO_INJECT_PREAMBLE}\n\n## TRACKER STATE 0 (Current)\n${memoForPrompt(memo)}`);
        if (settings.syspromptModules?.quests !== false) add('quests', formatQuests(memo));
        add('footer-reminder', footerReminder(settings, source));
    }
    add('maps', formatMaps(source, settings));
    if (!source.skipWIAN && (isLorebookAgentRuntimeActive(settings) || loreEntries(source).length)) {
        const loreText = formatLore(source, settings);
        const worldMatch = loreText.match(/## WORLD PROGRESSION REPORTS\n([\s\S]*)$/);
        if (worldMatch && loreText.startsWith('## WORLD PROGRESSION REPORTS')) {
            add('world-progression', loreText);
        } else if (worldMatch) {
            add('lore', loreText.slice(0, worldMatch.index).trim());
            add('world-progression', worldMatch[0]);
        } else {
            add('lore', loreText);
        }
    }

    return { contributions, settings, rng };
}

function lastUserIndex(messages) {
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].role === 'user') return index;
    }
    return -1;
}

function chatMessages(snapshot, resolveMedia) {
    const out = [];
    for (const message of snapshot.chat?.messages || []) {
        const payload = asObject(message.payload || message);
        if (payload.is_system && Array.isArray(payload.extra?.tool_invocations)) {
            const invocations = payload.extra.tool_invocations.filter(item => item && item.name);
            if (!invocations.length) continue;
            let content = '';
            if (out.length && out.at(-1)._isToolIntermediary) {
                content = out.pop().content;
            }
            out.push({
                role: 'assistant',
                content,
                tool_calls: invocations.map(inv => ({
                    id: String(inv.id || inv.name || ''),
                    type: 'function',
                    function: {
                        name: String(inv.name || ''),
                        arguments: typeof inv.parameters === 'string'
                            ? inv.parameters
                            : JSON.stringify(inv.parameters ?? {}),
                    },
                })),
            });
            for (const inv of invocations) {
                out.push({
                    role: 'tool',
                    tool_call_id: String(inv.id || inv.name || ''),
                    content: typeof inv.result === 'string'
                        ? (inv.result || '[No content]')
                        : JSON.stringify(inv.result ?? '[No content]'),
                });
            }
            continue;
        }
        const adjusted = (snapshot.mode === 'continue' && message.id === snapshot.targetMessageId && typeof snapshot.continuationPrefix === 'string')
            ? { ...payload, mes: snapshot.continuationPrefix }
            : {
                ...payload,
                media: resolveMedia?.(message.promptMedia || message.promptImages) || [],
                mes: [payload.mes, message.attachmentText].filter(Boolean).join('\n\n'),
            };
        if (!text(adjusted.mes) && !adjusted.is_user) continue;
        out.push({
            role: adjusted.is_user ? 'user' : (adjusted.is_system ? 'system' : 'assistant'),
            content: String(adjusted.mes || ''),
            ...(adjusted.media?.length ? { media: adjusted.media } : {}),
            ...(payload.extra?.is_tool_intermediary ? { _isToolIntermediary: true } : {}),
        });
    }
    return out.map(({ _isToolIntermediary, ...entry }) => entry);
}

function joinContents(items) {
    return items.map(item => item.content).filter(Boolean).join('\n\n');
}

/**
 * Compose OpenAI chat messages from a prompt snapshot. Prefers frozen
 * `contributions` when the snapshot job already committed them.
 */
export function composeNarratorMessages(promptSnapshot, options = {}) {
    const snapshot = asObject(promptSnapshot);
    const contributions = Array.isArray(snapshot.contributions) && snapshot.contributions.length
        ? snapshot.contributions
        : composePromptContributions(snapshot, options).contributions;
    const messages = [];
    const system = contributions.filter(item => SYSTEM_CONTRIBUTION_KINDS.includes(item.kind));
    const postHistory = contributions.filter(item => POST_HISTORY_CONTRIBUTION_KINDS.includes(item.kind));
    const userCore = contributions.filter(item => USER_CORE_CONTRIBUTION_KINDS.includes(item.kind));
    const legacy = contributions.filter(item => LEGACY_PROMPT_IDS.has(item.kind));
    const legacyMessage = ({ role, content, name }) => ({ role, content, ...(name ? { name } : {}) });
    const appendLegacy = position => messages.push(...legacy.filter(item => item.depth == null && item.position === position).map(legacyMessage));
    appendLegacy('beforeMain');
    if (system.length) messages.push({ role: 'system', content: joinContents(system) });
    appendLegacy('beforeHistory');
    const settings = mergeSnapshotSettings(snapshot);
    const rawHistory = chatMessages(snapshot, options.resolveMedia);
    const history = userCore.some(item => item.kind === 'cyoa') && settings.cyoaConfig?.stripOldChoicesFromPrompt !== false
        ? stripSupersededChoicesFromChatPrompt(rawHistory) : rawHistory;
    const userIndex = lastUserIndex(history);
    if (userCore.length && userIndex >= 0) {
        const original = text(history[userIndex].content) || '[Continue the narrative]';
        history[userIndex] = {
            ...history[userIndex],
            content: `${joinContents(userCore)}\n\n### CURRENT USER INPUT\n${original}`,
        };
    } else if (userCore.length && userIndex < 0) {
        history.push({
            role: 'user',
            content: `${joinContents(userCore)}\n\n### CURRENT USER INPUT\n[Continue the narrative]`,
        });
    }
    const retainedHistory = history.filter(message => text(message.content) || message.media?.length || message.tool_calls?.length);
    const inChat = new Map();
    for (const item of legacy.filter(item => item.depth != null).sort((a, b) => a.priority - b.priority)) {
        const index = Math.max(0, retainedHistory.length - item.depth);
        if (!inChat.has(index)) inChat.set(index, []);
        inChat.get(index).push(legacyMessage(item));
    }
    for (const [index, { media, ...message }] of retainedHistory.entries()) {
        messages.push(...(inChat.get(index) || []));
        messages.push(media?.length ? { ...message, content: [...(message.content ? [{ type: 'text', text: message.content }] : []), ...media] } : message);
    }
    messages.push(...(inChat.get(retainedHistory.length) || []));
    appendLegacy('afterHistory');
    if (postHistory.length) messages.push({ role: 'system', content: joinContents(postHistory) });
    appendLegacy('afterJailbreak');
    if (snapshot.mode === 'continue') messages.push({ role: 'user',
        content: 'Continue the last assistant message exactly from where it ends. Output only the new continuation; do not repeat the existing text.' });
    if (snapshot.mode === 'reply' && history.at(-1)?.role !== 'user' && (snapshot.targetMessageId || !snapshot.instruction)) messages.push({ role: 'user',
        content: 'Write the next assistant reply, continuing the narrative from the committed conversation.' });
    if (snapshot.instruction) messages.push({ role: 'user', content: snapshot.instruction });
    return messages;
}

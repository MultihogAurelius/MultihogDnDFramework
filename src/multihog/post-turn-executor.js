import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import {
    syncDungeonRealityState,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { hydrateRuntimeView } from '../../public/scripts/extensions/multihog/src/state/state-hydration.js';
import { shouldProcessRegexRelationshipUpdates } from '../../public/scripts/extensions/multihog/src/state/relationship-prompts.js';
import { buildRelationshipEffects, extractNarratorRelationshipCommands } from './relationship-effects.js';
import { isSkeletonBookName } from '../../public/scripts/extensions/multihog/src/state/lorebook-keyring.js';

export const DETERMINISTIC_POST_TURN_KINDS = Object.freeze([
    'map-and-relationships',
    'keyword-activation',
    'combat-rng',
]);

export const MODELED_AGENT_KINDS = Object.freeze([
    'state-tracker',
    'map-updater',
    'world-progression',
    'map-evolution',
    'lorebook-agent',
    'lorebook-cleanup',
    'world-progression-recheck',
]);

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordHits(haystack, keyword) {
    const needle = String(keyword || '').trim();
    if (needle.length < 2) return false;
    return new RegExp(`(?:^|\\W)${escapeRegExp(needle)}(?:$|\\W)`, 'i').test(haystack);
}

function turnMessages(chats, run) {
    const chat = chats?.getChat?.(run.chatId);
    const messages = chat?.messages || [];
    const assistant = messages.find(message => message.message_id === run.assistantMessageId);
    const user = messages.find(message => message.message_id === run.userMessageId);
    return { chat, messages, assistant, user };
}

function scanText(user, assistant) {
    return [user?.mes, assistant?.mes].filter(Boolean).join('\n');
}

function executeMapAndRelationships({ repository, chats, lore, run }) {
    const { messages, assistant } = turnMessages(chats, run);
    const map = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.MAP);
    const existing = asObject(map.value.dungeonReality);
    const captured = syncDungeonRealityState(existing, messages);
    const operations = [];
    if (captured.changed && captured.state) {
        operations.push({ type: 'set', path: 'dungeonReality', value: captured.state });
    }
    const componentWrites = operations.length ? [{
        component: MULTIHOG_COMPONENTS.MAP, expectedRevision: map.revision, operations,
    }] : [];
    // Use the policy frozen for this turn, not whatever configuration is visible now.
    const components = run.promptSnapshot?.components || {};
    const settings = hydrateRuntimeView({
        ...asObject(components['global-config']?.value),
        ...asObject(components['campaign-config']?.value),
        ...asObject(components.tracker?.value),
    });
    const commands = extractNarratorRelationshipCommands(assistant?.mes);
    let relationshipApplied = 0;
    let unresolvedRelationships = [];
    if (commands.length && shouldProcessRegexRelationshipUpdates(settings)) {
        const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const catalog = lore?.catalog?.({ scopeId: settings.lorebookScopeId || run.chatId }) || [];
        const applied = buildRelationshipEffects(tracker.value, commands, catalog, settings, 'narrator');
        relationshipApplied = applied.applied;
        unresolvedRelationships = applied.unresolved;
        if (applied.applied) {
            componentWrites.push({
                component: MULTIHOG_COMPONENTS.TRACKER, expectedRevision: tracker.revision,
                operations: applied.operations,
            });
        }
    }
    const output = {
        capturedMaps: Number(captured.capturedChunks || 0),
        mapChanged: Boolean(captured.changed),
        relationshipCommands: commands.length,
        relationshipApplied,
        unresolvedRelationships,
        errors: captured.errors || [],
    };
    return { output, componentWrites };
}

function executeKeywordActivation({ lore, chats, run }) {
    if (!lore) return { output: { matched: [], skipped: 'lore-repository-unavailable' } };
    const config = run.promptSnapshot?.components?.['campaign-config']?.value
        || {};
    const scopeId = String(config.lorebookScopeId || run.chatId);
    const { user, assistant } = turnMessages(chats, run);
    const haystack = scanText(user, assistant);
    const catalog = lore.catalog({ scopeId }) || [];
    const matched = [];
    for (const entry of catalog) {
        if (isSkeletonBookName(entry.book)) continue;
        if ((entry.keys || []).some(key => keywordHits(haystack, key))) matched.push(entry.id);
    }
    if (!matched.length) return { output: { matched: [], scopeId } };
    const current = lore.getScopeState(scopeId);
    const keywordActivatedKeys = [...new Set([
        ...(current.value.keywordActivatedKeys || []),
        ...matched,
    ])];
    // No revision churn if every matching key is already present.
    const scopeWrite = keywordActivatedKeys.length === (current.value.keywordActivatedKeys || []).length ? null
        : { expectedRevision: current.revision, state: { ...current.value, keywordActivatedKeys } };
    return { output: { matched, scopeId, keywordActivatedKeys }, scopeWrite };
}

function executeCombatRng({ repository, run }) {
    const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    const memo = String(tracker.value.currentMemo || '');
    return { combat: /\[COMBAT\][\s\S]*?\[\/COMBAT\]/i.test(memo) };
}

/**
 * Runs a claimed deterministic post-turn job. Agent jobs without a server
 * handler must stay queued; this function refuses them.
 */
export function executePostTurnJob({ repository, chats, lore, job }) {
    const run = getJobGenerationRun(repository, job);
    if (job.kind === 'map-and-relationships') {
        return executeMapAndRelationships({ repository, chats, lore, job, run });
    }
    if (job.kind === 'keyword-activation') {
        return executeKeywordActivation({ lore, chats, run });
    }
    if (job.kind === 'combat-rng') {
        return { output: executeCombatRng({ repository, run }) };
    }
    throw new Error(`No server handler for post-turn job kind: ${job.kind}`);
}

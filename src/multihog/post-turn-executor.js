import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import {
    syncDungeonRealityState,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { extractStateTrackerRelationshipCommands } from '../../public/scripts/extensions/multihog/src/state/relationship-commands.js';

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

function applyRelationshipDeltas(values, commands, loreEntries) {
    const next = { ...asObject(values) };
    let applied = 0;
    for (const command of commands) {
        const npc = String(command.npc || '').trim().toLowerCase();
        const entry = loreEntries.find(item => String(item.id).toLowerCase() === npc
            || String(item.label || '').toLowerCase() === npc);
        const id = entry?.id || command.npc;
        if (!id) continue;
        const current = { friendship: 0, affection: 0, ...asObject(next[id]) };
        current[command.field] = Number(current[command.field] || 0) + command.delta;
        next[id] = current;
        applied++;
    }
    return { values: next, applied };
}

function executeMapAndRelationships({ repository, chats, lore, job, run }) {
    const { messages, assistant } = turnMessages(chats, run);
    const map = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.MAP);
    const existing = asObject(map.value.dungeonReality);
    const captured = syncDungeonRealityState(existing, messages);
    const operations = [];
    if (captured.changed && captured.state) {
        operations.push({ type: 'set', path: 'dungeonReality', value: captured.state });
    }
    if (operations.length) {
        repository.commitComponent({
            scope: 'campaign', scopeId: run.chatId, component: MULTIHOG_COMPONENTS.MAP,
            expectedRevision: map.revision, mutationId: `post-turn-map:${job.id}`, operations,
            variantId: run.selectedVariantId,
        });
    }

    const { commands } = extractStateTrackerRelationshipCommands(String(assistant?.mes || ''));
    let relationshipApplied = 0;
    if (commands.length) {
        const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const catalog = lore?.catalog?.({ scopeId: run.chatId }) || [];
        const applied = applyRelationshipDeltas(tracker.value.npcRelationshipValues, commands, catalog);
        relationshipApplied = applied.applied;
        if (applied.applied) {
            repository.commitComponent({
                scope: 'campaign', scopeId: run.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
                expectedRevision: tracker.revision, mutationId: `post-turn-rel:${job.id}`,
                operations: [{ type: 'set', path: 'npcRelationshipValues', value: applied.values }],
                variantId: run.selectedVariantId,
            });
        }
    }
    return {
        capturedMaps: Number(captured.capturedChunks || 0),
        mapChanged: Boolean(captured.changed),
        relationshipCommands: commands.length,
        relationshipApplied,
        errors: captured.errors || [],
    };
}

function executeKeywordActivation({ lore, chats, run, job }) {
    if (!lore) return { matched: [], skipped: 'lore-repository-unavailable' };
    const config = run.promptSnapshot?.components?.['campaign-config']?.value
        || {};
    const scopeId = String(config.lorebookScopeId || run.chatId);
    const { user, assistant } = turnMessages(chats, run);
    const haystack = scanText(user, assistant);
    const catalog = lore.catalog({ scopeId }) || [];
    const matched = [];
    for (const entry of catalog) {
        if ((entry.keys || []).some(key => keywordHits(haystack, key))) matched.push(entry.id);
    }
    if (!matched.length) return { matched: [], scopeId };
    const current = lore.getScopeState(scopeId);
    const keywordActivatedKeys = [...new Set([
        ...(current.value.keywordActivatedKeys || []),
        ...matched,
    ])];
    lore.saveScopeState({
        scopeId,
        mutationId: `keyword-activation:${job.id}`,
        expectedRevision: current.revision,
        state: { ...current.value, keywordActivatedKeys },
        variantId: run.selectedVariantId,
        chatId: run.chatId,
    });
    return { matched, scopeId, keywordActivatedKeys };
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
        return executeKeywordActivation({ lore, chats, run, job });
    }
    if (job.kind === 'combat-rng') {
        return executeCombatRng({ repository, run });
    }
    throw new Error(`No server handler for post-turn job kind: ${job.kind}`);
}

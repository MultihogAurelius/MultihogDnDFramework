import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { buildDefaultSettings } from '../../public/scripts/extensions/multihog/src/state/defaults.js';
import { extractStateTrackerRelationshipCommands } from '../../public/scripts/extensions/multihog/src/state/relationship-commands.js';
import {
    buildModulesInstructionText,
    mergeMemo,
} from '../../public/scripts/extensions/multihog/memo-processor.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';

export const STATE_TRACKER_JOB_KIND = 'state-tracker';
export const STATE_TRACKER_LEASE_MS = 3 * 60 * 1000;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function trackerSettings(repository, chatId) {
    const defaults = buildDefaultSettings();
    const global = asObject(repository.getComponent('global', 'current', MULTIHOG_COMPONENTS.GLOBAL_CONFIG).value);
    const campaign = asObject(repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG).value);
    const tracker = asObject(repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.TRACKER).value);
    const scheduler = asObject(repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.SCHEDULER).value);
    return { ...defaults, ...global, ...campaign, ...tracker, ...scheduler };
}

function turnLines(chats, run) {
    const chat = chats?.getChat?.(run.chatId);
    const messages = chat?.messages || [];
    const user = messages.find(message => message.message_id === run.userMessageId);
    const assistant = messages.find(message => message.message_id === run.assistantMessageId);
    return [user, assistant].filter(Boolean).map(message => {
        const name = message.is_user ? 'Player' : (message.name || 'Narrator');
        return `${name}: ${text(message.mes)}`;
    }).filter(line => line.length > 8);
}

export function composeStateTrackerMessages(repository, chats, run) {
    const settings = trackerSettings(repository, run.chatId);
    const currentMemo = text(settings.currentMemo);
    const modulesText = buildModulesInstructionText(settings);
    const systemPrompt = String(settings.systemPromptTemplate || '')
        .replace('{{modulesText}}', modulesText);
    const direct = text(settings.stateTrackerDirectPrompt);
    const history = turnLines(chats, run).join('\n\n') || '(no committed turn text)';
    const userPrompt = [
        `## TRACKER STATE 0 (Current)\n${currentMemo || '(empty)'}`,
        `## NARRATIVE HISTORY (This turn)\n${history}`,
        direct ? `## DIRECT PROMPT\n${direct}` : '',
        settings.userPromptSuffix || '## OUTPUT ONLY CHANGED SECTIONS:',
    ].filter(Boolean).join('\n\n');
    return {
        settings,
        currentMemo,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
    };
}

function applyRelationshipDeltas(values, commands, loreEntries) {
    const next = { ...asObject(values) };
    let applied = 0;
    for (const command of commands) {
        const npc = String(command.npc || '').trim().toLowerCase();
        const entry = (loreEntries || []).find(item => String(item.id).toLowerCase() === npc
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

function cleanTrackerOutput(raw) {
    let cleaned = String(raw || '').trim();
    const memoBlocks = [...cleaned.matchAll(/<memo>([\s\S]*?)<\/memo>/gi)];
    if (memoBlocks.length) cleaned = memoBlocks[memoBlocks.length - 1][1].trim();
    else cleaned = cleaned.replace(/<\/?memo>/gi, '').trim();
    return cleaned;
}

/**
 * Runs a claimed State Tracker job against the frozen Narrator turn and
 * commits only the tracker memo / relationship fields.
 */
export async function executeStateTrackerJob({
    repository,
    chats,
    lore,
    job,
    provider,
    directories,
    readSecret,
}) {
    const run = getJobGenerationRun(repository, job);
    if (run.status === 'aborted') return { status: 'aborted' };
    const generationProfile = generationProfileFor(run, STATE_TRACKER_JOB_KIND);
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const composed = composeStateTrackerMessages(repository, chats, run);
    const profile = {
        ...generationProfile,
        config: { ...asObject(generationProfile.config), stream: false },
    };
    let text = '';
    try {
        for await (const event of provider.dispatch({
            purpose: STATE_TRACKER_JOB_KIND, runId: run.id, jobId: job.id,
            profile, secrets, messages: composed.messages,
        })) {
            if (event.type === 'delta' && event.text) text += event.text;
        }
    } catch (error) {
        if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
        throw new MultihogStateError(
            redactSecrets(error.message, secrets),
            error.code || 'PROVIDER_DISPATCH_FAILED',
            error.status || 502,
            redactSecrets(error.details, secrets),
        );
    }

    const cleaned = cleanTrackerOutput(text);
    const hasTaggedSection = /\[[^\]\/][^\]]*\][\s\S]*?\[\/[^\]]+\]/.test(cleaned);
    if (!cleaned || /^NO_CHANGES_DETECTED$/i.test(cleaned) || !hasTaggedSection) {
        return repository.completeJob({
            jobId: job.id, leaseToken: job.leaseToken, output: { changed: false, skipped: 'no-changes' },
        });
    }

    const { memo, commands } = extractStateTrackerRelationshipCommands(cleaned);
    const merged = mergeMemo(composed.currentMemo, memo);
    const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    const operations = [];
    if (merged !== composed.currentMemo) {
        operations.push({ type: 'set', path: 'currentMemo', value: merged });
    }
    if (commands.length) {
        const catalog = lore?.catalog?.({ scopeId: run.chatId }) || [];
        const applied = applyRelationshipDeltas(tracker.value.npcRelationshipValues, commands, catalog);
        if (applied.applied) {
            operations.push({ type: 'set', path: 'npcRelationshipValues', value: applied.values });
        }
    }
    if (operations.length) {
        repository.commitComponent({
            scope: 'campaign',
            scopeId: run.chatId,
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision,
            mutationId: `state-tracker:${job.id}`,
            operations,
            variantId: run.selectedVariantId,
        });
    }
    return repository.completeJob({
        jobId: job.id,
        leaseToken: job.leaseToken,
        output: {
            changed: merged !== composed.currentMemo,
            relationshipCommands: commands.length,
            memoLength: merged.length,
        },
    });
}

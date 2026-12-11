import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { hydrateRuntimeView } from '../../public/scripts/extensions/multihog/src/state/state-hydration.js';
import { extractStateTrackerRelationshipCommands } from '../../public/scripts/extensions/multihog/src/state/relationship-commands.js';
import {
    buildModulesInstructionText,
    mergeTrackerMemo,
    memoForTrackerContext,
    reconcileTrackerMemo,
    computeDelta,
} from '../../public/scripts/extensions/multihog/memo-processor.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { measurePromptText } from './prompt-accounting.js';
import { buildRelationshipEffects } from './relationship-effects.js';
import { getNpcRelationshipMax } from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';
import { buildStateTrackerRelationshipCommandInstruction, getRelationshipUpdateMode, RELATIONSHIP_UPDATE_MODES }
    from '../../public/scripts/extensions/multihog/src/state/relationship-prompts.js';

export const STATE_TRACKER_JOB_KIND = 'state-tracker';
export const STATE_TRACKER_LEASE_MS = 3 * 60 * 1000;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function trackerSettings(repository, run) {
    return hydrateRuntimeView(generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
        MULTIHOG_COMPONENTS.SCHEDULER,
    ]));
}

function turnLines(chats, run) {
    const chat = chats?.getChat?.(run.chatId);
    const messages = chat?.messages || [];
    const user = messages.find(message => message.message_id === run.userMessageId);
    const intermediaries = messages.filter(message =>
        !message.is_user && !message.is_system && message.extra?.tool_intermediary_for === run.assistantMessageId && text(message.mes));
    const assistant = messages.find(message => message.message_id === run.assistantMessageId);
    return [user, ...intermediaries, assistant].filter(Boolean).map(message => {
        const name = message.is_user ? 'Player' : (message.name || 'Narrator');
        return `${name}: ${text(message.mes)}`;
    }).filter(line => line.length > 8);
}

export function composeStateTrackerMessages(repository, chats, run) {
    const trackerDocument = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    const settings = trackerSettings(repository, run);
    const prepared = reconcileTrackerMemo(text(settings.currentMemo), settings.quests || [],
        { checkDeadlines: true, questsFrustration: !!settings.syspromptModules?.questsFrustration });
    const currentMemo = prepared.memo;
    const modulesText = buildModulesInstructionText(settings);
    const relationshipCommands = Boolean(settings.npcRelationshipBars)
        && getRelationshipUpdateMode(settings) === RELATIONSHIP_UPDATE_MODES.STATE_TRACKER;
    let systemPrompt = String(settings.systemPromptTemplate || '')
        .replace('{{modulesText}}', modulesText);
    if (relationshipCommands) {
        systemPrompt += '\n\n' + buildStateTrackerRelationshipCommandInstruction(
            getNpcRelationshipMax(settings), false, settings.npcRelationshipStateTrackerPrompt);
        systemPrompt += '\n\nA qualifying relationship award counts as a change. If only relationships changed, output the [RELATIONS] block by itself.';
    }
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
        memoPolicy: { modules: { party: settings.modules?.party !== false, 'benched party': settings.modules?.['benched party'] !== false },
            questsFrustration: !!settings.syspromptModules?.questsFrustration },
        scopeId: settings.lorebookScopeId || run.chatId,
        relationshipSettings: settings,
        relationshipCommands,
        currentMemo,
        quests: prepared.quests,
        trackerDocument,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
    };
}

function composeManualTrackerMessages(repository, run, job) {
    const plan = run.promptSnapshot.manualPlan;
    const index = job.payload?.manualChunk;
    if (!plan || !Number.isInteger(index) || typeof plan.chunks?.[index] !== 'string') {
        throw new MultihogStateError('Manual Tracker context is unavailable.', 'MANUAL_TRACKER_CONTEXT_REQUIRED', 409);
    }
    const trackerDocument = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    const prepared = reconcileTrackerMemo(String(trackerDocument.value.currentMemo || '').replace(/<\/?memo>/gi, '').trim(),
        trackerDocument.value.quests || [], { checkDeadlines: true, questsFrustration: plan.memoPolicy?.questsFrustration === true });
    const currentMemo = prepared.memo;
    const promptMemo = memoForTrackerContext(currentMemo, plan.memoPolicy).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    const audit = plan.options.mode === 'audit';
    const showPriorMemo = audit || plan.options.mode === 'direct' || plan.options.mode === 'character-setup';
    const history = (plan.priorMemos || []).map((memo, i, rows) =>
        `## TRACKER STATE ${i - rows.length}\n${memoForTrackerContext(String(memo || ''), plan.memoPolicy)
            .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')}`).join('\n\n');
    const user = [plan.lore ? `## WORLD LORE (Active campaign scope)\n${plan.lore}` : '',
        history,
        `## ${showPriorMemo ? 'PRIOR MEMO' : 'TRACKER STATE 0 (Current)'}\n${promptMemo || '(empty)'}`,
        `## NARRATIVE HISTORY${audit ? ` (Chunk ${index + 1} of ${plan.chunks.length})` : ''}\n${plan.chunks[index]}`,
        plan.options.instruction ? `## USER INSTRUCTION\n${plan.options.instruction}` : '',
        audit ? '## TASK\nRebuild and verify the complete State Memo against this narrative chunk. Preserve facts from the prior memo unless this chunk changes them.\n\n## OUTPUT THE COMPLETE VERIFIED STATE MEMO:'
            : plan.suffix || '## OUTPUT ONLY CHANGED OR NEW SECTIONS:',
    ].filter(Boolean).join('\n\n');
    if (audit && measurePromptText(plan.system + user).textTokens > plan.contextTokens) {
        throw new MultihogStateError('The memo and this audit chunk exceed the configured context budget. Increase it before retrying.',
            'TRACKER_CONTEXT_TOO_LARGE', 413);
    }
    return { currentMemo, quests: prepared.quests, trackerDocument, memoPolicy: plan.memoPolicy, relationshipCommands: plan.relationshipCommands,
        scopeId: plan.scopeId || run.chatId, relationshipSettings: { npcRelationshipMax: plan.relationshipMax },
        messages: [{ role: 'system', content: plan.system }, { role: 'user', content: user }] };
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
    const composed = run.mode === 'manual' ? composeManualTrackerMessages(repository, run, job)
        : composeStateTrackerMessages(repository, chats, run);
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
    const noChanges = /^NO_CHANGES_DETECTED$/i.test(cleaned);
    if (run.mode === 'manual' && !noChanges && (!cleaned || !hasTaggedSection)) {
        throw new MultihogStateError('State Tracker returned no valid memo sections. Retry the task or stop it.',
            'TRACKER_INVALID_OUTPUT', 502);
    }

    const parsed = extractStateTrackerRelationshipCommands(hasTaggedSection ? cleaned : '');
    const memo = parsed.memo;
    const commands = composed.relationshipCommands === false ? [] : parsed.commands;
    const merge = mergeTrackerMemo(composed.currentMemo, memo, { ...composed.memoPolicy,
        combatDefeatedUi: composed.trackerDocument.value.combatDefeatedUi || [] });
    const reconciled = reconcileTrackerMemo(merge.memo,
        composed.quests, { ...composed.memoPolicy, checkDeadlines: true });
    const merged = reconciled.memo;
    const tracker = composed.trackerDocument;
    const priorMemo = String(tracker.value.currentMemo || '').trim();
    const operations = [];
    if (JSON.stringify(merge.combatDefeatedUi) !== JSON.stringify(tracker.value.combatDefeatedUi || [])) {
        operations.push({ type: 'set', path: 'combatDefeatedUi', value: merge.combatDefeatedUi });
    }
    if (merged !== priorMemo) {
        operations.push({ type: 'set', path: 'currentMemo', value: merged },
            { type: 'set', path: 'lastDelta', value: computeDelta(priorMemo, merged) });
    }
    if (JSON.stringify(reconciled.quests) !== JSON.stringify(tracker.value.quests || [])) {
        operations.push({ type: 'set', path: 'quests', value: reconciled.quests });
    }
    const relationships = buildRelationshipEffects(tracker.value, commands,
        lore?.catalog?.({ scopeId: composed.scopeId }) || [], composed.relationshipSettings);
    operations.push(...relationships.operations);
    return repository.completeJob({
        jobId: job.id,
        leaseToken: job.leaseToken,
        componentWrites: operations.length ? [{
            component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision,
            operations,
        }] : [],
        output: {
            changed: operations.length > 0,
            relationshipCommands: commands.length,
            relationshipApplied: relationships.applied,
            unresolvedRelationships: relationships.unresolved,
            memoLength: merged.length,
            levelUp: /LEVEL_UP=true/i.test(merged),
        },
    });
}

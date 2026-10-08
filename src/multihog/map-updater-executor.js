import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import {
    extractFooterLocation,
    formatDungeonMapForUpdater,
    getDungeonMessageText,
    locationContainsSiteRoot,
    normalizeDungeonLabel,
    normalizeMapSiteKind,
    resolveBuildingPopulationTarget,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import { DEFAULT_MAP_UPDATER_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-updater-prompt.js';
import { selectMapUpdaterSystemPrompt } from '../../public/scripts/extensions/multihog/map-updater-direct-prompt.js';
import {
    BUILDING_POPULATION_MIN_LOOKBACK_TURNS,
    extractPartyMemberNames,
    formatPartyRosterForMapUpdater,
    isPartyMemberAssetName,
    resolveMapUpdaterStoryWindow,
    validateBuildingPopulationTransaction,
    validatePartyMemberRemovalTransaction,
} from '../../public/scripts/extensions/multihog/map-updater-lib.js';
import {
    extractCurrentTimeStr,
    formatAgentChatLogFromIndex,
} from '../../public/scripts/extensions/multihog/memo-processor.js';
import { prepareDungeonMapTransaction, loadDungeonMapContext } from './dungeon-map-context.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';

export const MAP_UPDATER_JOB_KIND = 'map-updater';
export const MAP_UPDATER_LEASE_MS = 3 * 60 * 1000;
const MAX_CORRECTION_ATTEMPTS = 1;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

export function mapUpdaterSettings(repository, run) {
    return generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
        MULTIHOG_COMPONENTS.SCHEDULER,
        MULTIHOG_COMPONENTS.MAP,
    ]);
}

function isMapUpdaterNoop(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value.noop === true) return true;
    return Array.isArray(value.operations) && value.operations.length === 0;
}

function kindRule(kind) {
    if (kind === 'SETTLEMENT') {
        return 'Ordinary settlement structures the party enters are BUILDING assets in the current district. OBJECT is props only.';
    }
    return `${kind === 'INTERIOR' ? 'INTERIOR' : 'DUNGEON'} is room-scale. If the party enters a newly invented room the map lacks, ADD_AREA from the narrative.`;
}

function partyRosterSection(memo) {
    const roster = formatPartyRosterForMapUpdater(memo);
    if (!roster) return '';
    return `
## PARTY (must not exist as assets)
These names are the active party. Never ADD_ASSET them.
${roster}
`;
}

function rejectPartyMemberAssets(transaction, memo) {
    const partyNames = extractPartyMemberNames(memo);
    if (!partyNames.length || !transaction || typeof transaction !== 'object') return [];
    const ops = Array.isArray(transaction.operations) ? transaction.operations : [];
    return ops.flatMap((operation, index) => {
        if (String(operation?.op || '').toUpperCase() !== 'ADD_ASSET') return [];
        const name = String(operation?.name || '').trim();
        if (!isPartyMemberAssetName(name, partyNames)) return [];
        return [{
            code: 'PARTY_MEMBER_NOT_AN_ASSET',
            path: `operations[${index}].name`,
            hint: `"${name}" is a [PARTY] member. Do not ADD_ASSET the player or party.`,
        }];
    });
}

function formatBuildingPopulationBundle(target) {
    if (!target) return '';
    return `
## FIRST-ENTRY BUILDING POPULATION (MANDATORY THIS PASS)
District: ${target.area.id} | ${target.area.name}
Building: ${target.building?.id || target.untrackedName}
Explicitly finish with SET_ASSET on the BUILDING using notEntered:false.`;
}

function previousFooterForSite(chat, siteRoot) {
    let skippedCurrentFooter = false;
    for (let index = (Array.isArray(chat) ? chat.length : 0) - 1; index >= 0; index--) {
        const message = chat[index];
        if (message?.is_user || message?.is_system) continue;
        const location = extractFooterLocation(getDungeonMessageText(message));
        if (location && !skippedCurrentFooter) {
            skippedCurrentFooter = true;
            continue;
        }
        if (location && locationContainsSiteRoot(location, siteRoot)) return location;
    }
    return siteRoot;
}

function formatLocationSection(loaded, { exitPass = false, previousLocation = '' } = {}) {
    if (exitPass) {
        return `## SITE EXIT CLEANUP (MANDATORY REVIEW)
Departed mapped site: ${loaded.context.siteRoot}
Previous footer location: ${previousLocation || loaded.context.siteRoot}
Current footer location: ${loaded.currentLocation || 'Unknown'}
Review CREATURE assets who left with the party. Do not add assets on the destination map.`;
    }
    return `## CURRENT LOCATION
${loaded.currentLocation || 'Unknown'}
Parsed from the narrator status footer.`;
}

function formatFailure(errors) {
    return JSON.stringify({
        ok: false,
        retryable: true,
        code: errors?.[0]?.code || 'INVALID_MAP_TRANSACTION',
        errors: errors || [],
    }, null, 2);
}

function currentTimeFrom(settings, recentStory) {
    const timeRegex = /(\d{1,2}:\d{2}\s*(?:AM|PM)?,\s*(?:Day\s*\d+|\d{1,2}\/\d{1,2}\/\d+))/i;
    const narrativeTimeMatch = String(recentStory || '').match(timeRegex);
    const memoTimeMatch = settings.currentMemo?.match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
    const cleanMemoTime = memoTimeMatch ? extractCurrentTimeStr(memoTimeMatch[1]) : '';
    return narrativeTimeMatch ? narrativeTimeMatch[1] : cleanMemoTime;
}

function recentStoryContext(messages, settings, extra = {}) {
    const window = resolveMapUpdaterStoryWindow(messages, settings, extra);
    return formatAgentChatLogFromIndex(messages, window.startIdx, !!settings.routerIncludeHidden, window.sinceLastRun);
}

export function composeMapUpdaterUserPrompt(loaded, {
    recentStory,
    memo,
    currentTime,
    populationTarget = null,
    exitPass = false,
    previousLocation = '',
} = {}) {
    const kind = normalizeMapSiteKind(loaded.context.document?.kind);
    return `UPDATE THE ATTACHED MAP
Exact site root: ${loaded.context.siteRoot}
Kind: ${kind}
${kindRule(kind)}

${formatLocationSection(loaded, { exitPass, previousLocation })}
${partyRosterSection(memo)}
## CURRENT IN-WORLD TIME (AUTHORITATIVE)
${currentTime || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForUpdater(loaded.context.document, loaded.currentLocation)}
${formatBuildingPopulationBundle(populationTarget)}

## RECENT STORY
${recentStory || '(No additional recent context.)'}
Output only the required JSON object. Use {"noop":true} when no durable map fact changed.`;
}

function correctionPrompt(loaded, recentStory, priorOutput, errors, attempt, memo, currentTime, populationTarget, promptOpts) {
    return `CORRECTION PASS ${attempt}
Your previous map update was rejected. Return a complete corrected JSON object, not a patch.

VALIDATION ERRORS
${formatFailure(errors)}

PREVIOUS OUTPUT
${priorOutput}

${formatLocationSection(loaded, promptOpts)}
${partyRosterSection(memo)}
## CURRENT IN-WORLD TIME (AUTHORITATIVE)
${currentTime || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForUpdater(loaded.context.document, loaded.currentLocation)}
${formatBuildingPopulationBundle(populationTarget)}

## RECENT STORY
${recentStory || '(No additional recent context.)'}
Output only the corrected JSON object.`;
}

function cadenceDue(settings, chatLength) {
    const lastLen = Number(settings.mapUpdaterLastRunChatLength) || 0;
    const runEvery = Math.max(1, Number(settings.mapUpdaterRunEvery) || 1);
    if (lastLen <= 0) return true;
    return (Number(chatLength) - lastLen) >= runEvery;
}

async function collectText(provider, request) {
    let output = '';
    let bytes = 0;
    for await (const event of provider.dispatch(request)) {
        if (event.type === 'delta' && event.text) {
            bytes += Buffer.byteLength(event.text, 'utf8');
            if (bytes > MAX_RESPONSE_BYTES) {
                throw new MultihogStateError('Map Updater output exceeds the response limit.', 'MAP_UPDATER_RESPONSE_TOO_LARGE', 502);
            }
            output += event.text;
        }
    }
    return output;
}

function completeSkip(repository, job, skipped, extra = {}) {
    return repository.completeJob({
        jobId: job.id, leaseToken: job.leaseToken, output: { changed: false, skipped, ...extra },
    });
}

const NO_STAMP_SKIPS = new Set(['no_active_map', 'no_such_map', 'location_mapping_off', 'disabled', 'not_due']);

function watermarkWrites(scheduler, map, chatLength, { stamp = true, mapOps = [] } = {}) {
    const writes = [];
    if (stamp) writes.push({ component: MULTIHOG_COMPONENTS.SCHEDULER, expectedRevision: scheduler.revision, operations: [
        { type: 'set', path: 'mapUpdaterLastRunChatLength', value: Number(chatLength) || 0 },
        { type: 'set', path: 'mapUpdaterLastRunAt', value: Date.now() },
    ] });
    if (mapOps.length) writes.push({ component: MULTIHOG_COMPONENTS.MAP, expectedRevision: map.revision, operations: mapOps });
    return writes;
}

async function runOccupancyPass({
    lore, job, run, provider, secrets, settings, messages,
    loadedContext, trigger = 'normal', deferWatermark = false,
}) {
    if (loadedContext.skipped) return loadedContext;
    const loaded = { context: loadedContext, currentLocation: loadedContext.currentLocation };
    const exitPass = trigger === 'site_exit';
    const populationTarget = exitPass
        ? null
        : resolveBuildingPopulationTarget(loadedContext.document, loadedContext.currentLocation);
    const memo = text(settings.currentMemo);
    const recentStory = recentStoryContext(messages, settings, {
        minLookbackTurns: populationTarget ? BUILDING_POPULATION_MIN_LOOKBACK_TURNS : null,
    });
    const currentTime = currentTimeFrom(settings, recentStory);
    const promptOpts = {
        exitPass,
        previousLocation: exitPass ? previousFooterForSite(messages, loadedContext.siteRoot) : '',
    };
    const systemPrompt = selectMapUpdaterSystemPrompt('', settings.mapUpdaterSystemPrompt || DEFAULT_MAP_UPDATER_SYSTEM_PROMPT);
    let prompt = composeMapUpdaterUserPrompt(loaded, {
        recentStory, memo, currentTime, populationTarget, ...promptOpts,
    });
    const profile = {
        ...asObject(run.profile),
        config: { ...asObject(run.profile?.config), stream: false },
    };
    let lastIssues = [];
    let lastOutput = '';
    for (let attempt = 0; attempt <= MAX_CORRECTION_ATTEMPTS; attempt++) {
        lastOutput = await collectText(provider, {
            purpose: MAP_UPDATER_JOB_KIND, runId: run.id, jobId: job.id,
            profile, secrets, messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: prompt },
            ],
        });
        const parsed = parseMapArchitectResponse(lastOutput);
        if (!parsed.value) {
            lastIssues = [{ code: 'INVALID_JSON', path: '$', hint: parsed.error || 'No JSON object was found.' }];
            if (attempt < MAX_CORRECTION_ATTEMPTS) {
                prompt = correctionPrompt(loaded, recentStory, lastOutput, lastIssues, attempt + 1, memo, currentTime, populationTarget, promptOpts);
                continue;
            }
            break;
        }
        const partyIssues = rejectPartyMemberAssets(parsed.value, memo);
        const partyRemovalIssues = validatePartyMemberRemovalTransaction(parsed.value, loadedContext.document, memo);
        const populationIssues = validateBuildingPopulationTransaction(parsed.value, populationTarget);
        lastIssues = [...partyIssues, ...partyRemovalIssues, ...populationIssues];
        if (lastIssues.length) {
            if (attempt < MAX_CORRECTION_ATTEMPTS) {
                prompt = correctionPrompt(loaded, recentStory, lastOutput, lastIssues, attempt + 1, memo, currentTime, populationTarget, promptOpts);
                continue;
            }
            break;
        }
        if (isMapUpdaterNoop(parsed.value)) {
            return { ok: true, noop: true, siteRoot: loadedContext.siteRoot, stamp: !deferWatermark };
        }
        const committed = prepareDungeonMapTransaction({
            lore,
            context: loadedContext,
            transaction: parsed.value,
            currentTime,
            scopeId: String(settings.lorebookScopeId || run.chatId),
        });
        if (!committed.ok) {
            lastIssues = committed.errors || [{ code: 'MAP_COMMIT_FAILED', path: 'map', hint: 'Persistence rejected the transaction.' }];
            if (lastIssues.some(issue => issue.code === 'REVISION_CONFLICT')) {
                throw new MultihogStateError('The mapped book changed while the model was running.', 'REVISION_CONFLICT', 409);
            }
            if (attempt < MAX_CORRECTION_ATTEMPTS && committed.retryable !== false) {
                prompt = correctionPrompt(loaded, recentStory, lastOutput, lastIssues, attempt + 1, memo, currentTime, populationTarget, promptOpts);
                continue;
            }
            break;
        }
        return {
            ok: true, noop: false, siteRoot: loadedContext.siteRoot,
            operationId: committed.operationId, stamp: !deferWatermark,
            loreOperations: committed.operations || [], expectedBookRevisions: committed.expectedBookRevisions || {},
        };
    }
    throw new MultihogStateError(text(lastOutput)
        ? 'Map Updater returned an invalid transaction after correction.'
        : 'Map Updater returned no transaction after correction.',
    text(lastOutput) ? 'MAP_UPDATER_INVALID_TRANSACTION' : 'MAP_UPDATER_EMPTY_RESPONSE', 502, lastIssues);
}

/**
 * Runs a claimed Map Updater job: skip when mapping is off or the cadence is
 * not due, otherwise occupancy (and site-exit) against the Locations book.
 */
export async function executeMapUpdaterJob({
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
    const settings = mapUpdaterSettings(repository, run);
    const scheduler = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
    const map = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.MAP);
    const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    if (settings.enabled === false || settings.mapUpdaterEnabled === false) return completeSkip(repository, job, 'disabled');
    if (!isLocationMappingEnabled(settings)) return completeSkip(repository, job, 'location_mapping_off');
    if (!lore) return completeSkip(repository, job, 'no_active_map');
    const generationProfile = generationProfileFor(run, MAP_UPDATER_JOB_KIND);
    const agentRun = { ...run, profile: generationProfile };
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const messages = chats?.getChat?.(run.chatId)?.messages || [];
    const chatLength = messages.length;
    const currentContext = loadDungeonMapContext({ lore, chats, run, settings });
    const currentRoot = currentContext.skipped ? '' : text(currentContext.siteRoot);
    const previousRoot = text(settings.mapUpdaterLastSiteRoot);
    let pendingExitRoot = text(settings.mapUpdaterPendingExitRoot);
    const rootsDiffer = normalizeDungeonLabel(previousRoot) !== normalizeDungeonLabel(currentRoot);
    const mapOps = [];
    if (!pendingExitRoot && previousRoot && currentRoot && rootsDiffer) {
        pendingExitRoot = previousRoot;
        mapOps.push({ type: 'set', path: 'mapUpdaterPendingExitRoot', value: previousRoot });
    }
    const forceBuilding = Boolean(currentRoot && resolveBuildingPopulationTarget(currentContext.document, currentContext.currentLocation));
    const due = cadenceDue(settings, chatLength) || forceBuilding || Boolean(pendingExitRoot);
    if (!due) return completeSkip(repository, job, 'not_due');

    // Inspect both maps before the first provider yield. The second pass must
    // not silently adopt an edit made while the departure pass was running.
    const exitContext = pendingExitRoot ? loadDungeonMapContext({ lore, chats, run, settings, siteRoot: pendingExitRoot }) : null;
    const resumedPendingSite = Boolean(exitContext?.entryId && exitContext.entryId === currentContext.entryId);
    if (resumedPendingSite) mapOps.push({ type: 'set', path: 'mapUpdaterPendingExitRoot', value: '' });
    const expectedBookRevisions = Object.fromEntries([exitContext, currentContext]
        .filter(context => context && !context.skipped).map(context => [context.bookName, context.bookRevision]));
    const expectedScopeRevision = lore.getScopeState(settings.lorebookScopeId || run.chatId).revision;
    const componentChecks = [[MULTIHOG_COMPONENTS.TRACKER, tracker], [MULTIHOG_COMPONENTS.SCHEDULER, scheduler],
        [MULTIHOG_COMPONENTS.MAP, map]].map(([component, inspected]) => ({ component, expectedRevision: inspected.revision }));

    try {
        const occupancyDue = cadenceDue(settings, chatLength) || forceBuilding || resumedPendingSite;
        let exitResult = null;
        if (pendingExitRoot && !resumedPendingSite) {
            exitResult = await runOccupancyPass({
                lore, job, run: agentRun, provider, secrets, settings, messages,
                loadedContext: exitContext, trigger: 'site_exit', deferWatermark: occupancyDue,
            });
            mapOps.push({ type: 'set', path: 'mapUpdaterPendingExitRoot', value: '' });
            if (currentRoot) mapOps.push({ type: 'set', path: 'mapUpdaterLastSiteRoot', value: currentRoot });
        } else if (currentRoot && rootsDiffer) {
            mapOps.push({ type: 'set', path: 'mapUpdaterLastSiteRoot', value: currentRoot });
        }

        let occupancy = null;
        if (occupancyDue) {
            occupancy = await runOccupancyPass({
                lore, job, run: agentRun, provider, secrets, settings, messages,
                loadedContext: currentContext,
            });
            if (occupancy.siteRoot) mapOps.push({ type: 'set', path: 'mapUpdaterLastSiteRoot', value: occupancy.siteRoot });
        }

        const skipped = occupancy?.skipped || (!occupancyDue && !exitResult ? 'not_due' : null);
        const stamp = occupancy
            ? occupancy.stamp !== false && !NO_STAMP_SKIPS.has(String(occupancy.skipped || ''))
            : Boolean(exitResult) && !NO_STAMP_SKIPS.has(String(exitResult.skipped || ''));
        const passes = [exitResult, occupancy].filter(Boolean);
        const operations = passes.flatMap(pass => pass.loreOperations || []);
        const componentWrites = watermarkWrites(scheduler, map, chatLength, { stamp, mapOps });
        const loreWrite = operations.length ? { operations, expectedScopeRevision,
            expectedBookRevisions: Object.assign({}, ...passes.map(pass => pass.expectedBookRevisions || {})) } : null;
        return repository.completeJob({
            jobId: job.id, leaseToken: job.leaseToken, componentWrites, loreWrite, loreRepository: lore,
            componentChecks, loreChecks: { expectedScopeRevision, expectedBookRevisions },
            output: {
                changed: occupancy?.ok === true && occupancy?.noop === false,
                ok: occupancy ? occupancy.ok !== false : exitResult?.ok !== false,
                noop: occupancy?.noop === true,
                skipped: skipped || null,
                siteRoot: occupancy?.siteRoot || currentRoot,
                exit: exitResult ? Object.fromEntries(Object.entries(exitResult).filter(([key]) => !['loreOperations', 'expectedBookRevisions'].includes(key))) : null,
            },
        });
    } catch (error) {
        if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
        throw new MultihogStateError(
            redactSecrets(error.message, secrets),
            error.code || 'PROVIDER_DISPATCH_FAILED',
            error.status || 502,
            redactSecrets(error.details, secrets),
        );
    }
}

import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS, campaignComponentForKey } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import {
    findLatestDungeonLocation,
    normalizeDungeonLabel,
    normalizeMapSiteKind,
    pickActiveSiteForLocation,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import {
    appendEvolutionBacklogEntry,
    appendEvolutionThreads,
    describeEvolutionBacklog,
    describeEvolutionThreads,
    describeEvolutionTimeWindow,
    evolutionIntervalHoursForSettings,
    formatMapEvolutionRecentStory,
    isEvolutionNoop,
    pickSitesForEvolutionTick,
    resolvePlayerBubble,
    stampEvolutionLastFired,
    summarizeEvolutionDigest,
    threadsFromMapTransaction,
} from '../../public/scripts/extensions/multihog/map-evolution-lib.js';
import { DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-evolution-prompt.js';
import { selectMapEvolutionSystemPrompt } from '../../public/scripts/extensions/multihog/map-evolution-direct-prompt.js';
import { extractCurrentTimeStr, parseInWorldTime } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { prepareDungeonMapTransaction } from './dungeon-map-context.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { initialUserPrompt, correctionPrompt, EVOLUTION_AUTHORITY_CONTRACT } from '../../public/scripts/extensions/multihog/map-evolution-prompt-builder.js';
import { isCombatMemoActive } from '../../public/scripts/multihog/combat-state.js';
import { scopedEvolutionReports, pendingEvolutionReports, stampEvolutionReports, compressEvolutionThreads } from './evolution-memory.js';

export const MAP_EVOLUTION_JOB_KIND = 'map-evolution';
export const MAP_EVOLUTION_LEASE_MS = 3 * 60 * 1000;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function runtimeSettings(repository, run) {
    return generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
        MULTIHOG_COMPONENTS.SCHEDULER,
        MULTIHOG_COMPONENTS.MAP,
    ]);
}

function complete(repository, job, output, componentWrites = [], loreWrite = null, loreRepository = null) {
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output, componentWrites, loreWrite, loreRepository });
}

function memoTime(settings) {
    const block = String(settings.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '';
    return extractCurrentTimeStr(block);
}

function mappedSites(lore, scopeId) {
    const sites = [];
    const roots = new Set();
    for (const site of lore.listMaps({ scopeId })) {
        const siteRoot = site.document.site || site.label;
        const root = normalizeDungeonLabel(siteRoot);
        if (roots.has(root)) throw new MultihogStateError('More than one scoped map has this canonical site name.',
            'MAP_SITE_AMBIGUOUS', 409);
        roots.add(root);
        sites.push({
            uid: String(site.uid),
            entryId: site.entryId,
            siteRoot,
            kind: normalizeMapSiteKind(site.document.kind),
            document: site.document,
            bookName: site.book,
            bookRevision: site.bookRevision,
        });
    }
    return sites;
}

function lastMinutes(lastFiredBySite, siteId) {
    const label = asObject(lastFiredBySite)[siteId];
    const parsed = parseInWorldTime(label);
    return Number.isFinite(parsed) ? parsed : -1;
}

function mapStateWrites(documents, operations) {
    if (!operations.length) return [];
    const groups = new Map();
    for (const operation of operations) {
        const owner = campaignComponentForKey(operation.path.split('.')[0]);
        if (![MULTIHOG_COMPONENTS.MAP, MULTIHOG_COMPONENTS.SCHEDULER].includes(owner)) {
            throw new Error(`Map Evolution does not own ${operation.path}.`);
        }
        if (!groups.has(owner)) groups.set(owner, []);
        groups.get(owner).push(operation);
    }
    return [...groups].map(([component, operations]) => ({ component, expectedRevision: documents[component].revision, operations }));
}

function contextFor(site, currentLocation) {
    return {
        bookName: site.bookName,
        bookRevision: site.bookRevision,
        uid: String(site.uid),
        entryId: site.entryId,
        siteRoot: site.siteRoot,
        currentLocation,
        document: site.document,
        books: { [site.bookName]: site.book },
    };
}

async function collectText(provider, request) {
    let output = '';
    for await (const event of provider.dispatch(request)) {
        if (event.type === 'delta' && event.text) output += event.text;
    }
    return output;
}

function promptFor(site, settings, messages, currentLocation, currentTime, lastLabel, manual, reports, digest, trigger) {
    const partyIsHere = normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(
        pickActiveSiteForLocation([site], currentLocation)?.siteRoot);
    const bubble = partyIsHere ? resolvePlayerBubble(site.document, currentLocation, {
        combatActive: isCombatMemoActive(settings.currentMemo),
    }) : { frozenAreaIds: [], combatActive: false, area: null };
    const timeWindow = describeEvolutionTimeWindow(lastLabel, currentTime);
    return { bubble, options: {
        site, trigger: manual ? 'manual' : trigger, worldReports: reports, digest,
        bubble, currentLocation, partyIsHere,
        onSitePreset: settings.mapEvolutionOnSitePreset === 'standard' ? 'standard' : 'dynamic',
        timeWindow, backlog: describeEvolutionBacklog(settings.mapEvolutionBacklogBySite, site.entryId, timeWindow.elapsedMinutes),
        threads: describeEvolutionThreads(settings.mapEvolutionThreadsBySite, site.entryId),
        directInstruction: manual?.instruction || '',
        recentStory: formatMapEvolutionRecentStory(messages, settings, manual?.lookback),
    } };
}

/** Advance every due mapped site selected for this turn and persist its per-site clock. */
export async function executeMapEvolutionJob({ repository, chats, lore, job, provider, directories, readSecret }) {
    const run = getJobGenerationRun(repository, job);
    const manual = run.mode === 'manual' && run.promptSnapshot?.agentKind === MAP_EVOLUTION_JOB_KIND
        ? run.promptSnapshot.manualEvolution : null;
    const settings = runtimeSettings(repository, run);
    const documents = Object.fromEntries([MULTIHOG_COMPONENTS.MAP, MULTIHOG_COMPONENTS.SCHEDULER, MULTIHOG_COMPONENTS.TRACKER]
        .map(component => [component, repository.getComponent('campaign', run.chatId, component)]));
    if (manual?.timeAdvance) {
        if (documents.tracker.revision !== manual.timeAdvance.expectedRevision) {
            throw new MultihogStateError('Campaign time changed after simulation was queued.', 'REVISION_CONFLICT', 409);
        }
        // Planned time is private input until the complete map pass commits. Retrying
        // a failed provider call cannot advance the clock a second time.
        settings.currentMemo = manual.timeAdvance.memo;
    }
    const stateOperations = [];
    const loreOperations = [];
    const expectedBookRevisions = {};
    if (!manual && (settings.mapEvolutionEnabled === false || settings.routerEnabled === false)) {
        return complete(repository, job, { changed: false, skipped: 'disabled' });
    }
    if (!isLocationMappingEnabled(settings)) {
        return complete(repository, job, { changed: false, skipped: 'location_mapping_off' });
    }
    if (!lore) throw new MultihogStateError('Lorebook repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const scopeId = String(settings.lorebookScopeId || run.chatId);
    if (manual && manual.scopeId !== scopeId) throw new MultihogStateError('The queued map scope is unavailable.', 'MAP_SCOPE_CONFLICT', 409);
    const sites = mappedSites(lore, scopeId);
    if (manual && manual.siteIds.some(id => !sites.some(site => site.entryId === id))) {
        throw new MultihogStateError('A queued map was deleted or moved outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
    }
    if (!sites.length) return complete(repository, job, { changed: false, skipped: 'no_maps' });
    const messages = chats.getChat(run.chatId).messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    const currentTime = memoTime(settings);
    const currentMinutes = parseInWorldTime(currentTime);
    if (!currentTime || !Number.isFinite(currentMinutes) || currentMinutes < 0) {
        if (manual) throw new MultihogStateError('Set a valid campaign time before running Map Evolution.', 'MAP_TIME_REQUIRED', 409);
        return complete(repository, job, { changed: false, skipped: 'time-unavailable' });
    }
    const currentRoot = pickActiveSiteForLocation(sites, currentLocation)?.siteRoot || '';
    let fired = asObject(settings.mapEvolutionLastFiredBySite);
    const nextDue = { ...asObject(settings.mapEvolutionNextDueBySite) };
    const intervalHoursFor = evolutionIntervalHoursForSettings(settings, pickActiveSiteForLocation(sites, currentLocation)?.entryId || '');
    const selection = manual ? { baseline: [], due: sites.filter(site => manual.siteIds.includes(site.entryId)) } : pickSitesForEvolutionTick(sites, {
        scope: settings.mapEvolutionTickScope,
        count: settings.mapEvolutionTickCount,
        randomize: settings.mapEvolutionTickRandomize !== false,
        selectedSiteIds: settings.mapEvolutionSelectedSiteIds,
        currentRoot,
        currentMinutes,
        intervalHoursFor,
        lastFiredMinutesFor: root => lastMinutes(fired, root),
        nextDueMinutesFor: id => nextDue[id],
    });
    // The same required job owns departure and interval work. Failure cannot consume
    // the departure marker, and names/renames are never the remembered identity.
    const currentSiteId = pickActiveSiteForLocation(sites, currentLocation)?.entryId || '';
    const departure = !manual && settings.mapEvolutionLastSiteId && settings.mapEvolutionLastSiteId !== currentSiteId
        ? sites.find(site => site.entryId === settings.mapEvolutionLastSiteId) : null;
    const exitSite = departure && lastMinutes(fired, departure.entryId) !== currentMinutes ? departure : null;
    if (!manual) {
        if (exitSite && !selection.due.some(site => site.entryId === exitSite.entryId)) selection.due.unshift(exitSite);
        selection.baseline = selection.baseline.filter(site => !selection.due.some(due => due.entryId === site.entryId));
        if (settings.mapEvolutionLastSiteId !== currentSiteId) {
            stateOperations.push({ type: 'set', path: 'mapEvolutionLastSiteId', value: currentSiteId });
        }
    }
    if (selection.baseline.length) {
        fired = stampEvolutionLastFired(fired, selection.baseline.map(site => site.entryId), currentTime);
        stateOperations.push({ type: 'set', path: 'mapEvolutionLastFiredBySite', value: fired });
    }
    if (!selection.due.length) {
        return complete(repository, job, { changed: false, skipped: selection.baseline.length ? 'baseline' : 'not_due',
            baselinedSites: selection.baseline.map(site => site.siteRoot) }, mapStateWrites(documents, stateOperations));
    }
    const generationProfile = generationProfileFor(run, MAP_EVOLUTION_JOB_KIND);
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const profile = { ...generationProfile, config: { ...asObject(generationProfile.config), stream: false } };
    const results = [];
    const reports = scopedEvolutionReports(lore, scopeId);
    const digest = [];
    try {
        for (const site of selection.due) {
            const key = site.entryId;
            const lastLabel = fired[key] || '';
            const pressures = manual?.instruction ? [] : pendingEvolutionReports(reports, settings, site);
            const trigger = site.entryId === exitSite?.entryId ? 'site_exit' : 'interval';
            const prompt = promptFor(site, settings, messages, currentLocation, currentTime, lastLabel, manual, pressures, digest.join('\n'), trigger);
            const request = { purpose: MAP_EVOLUTION_JOB_KIND, runId: run.id, jobId: job.id, profile, secrets };
            let userPrompt = `EVOLVE THIS MAP\n${initialUserPrompt(prompt.options)}`;
            let transaction, committed, rawOutcomes;
            for (let attempt = 0; attempt < 3; attempt++) {
                const raw = await collectText(provider, { ...request, messages: [
                    { role: 'system', content: selectMapEvolutionSystemPrompt(manual?.instruction,
                        `${settings.mapEvolutionSystemPrompt || DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT}\n\n${EVOLUTION_AUTHORITY_CONTRACT}`) },
                    { role: 'user', content: userPrompt },
                ] });
                const parsed = parseMapArchitectResponse(raw);
                transaction = parsed.value ? { ...parsed.value } : null;
                rawOutcomes = transaction?.report_outcomes;
                if (transaction) delete transaction.report_outcomes;
                committed = !transaction ? { ok: false, errors: [{ code: 'MAP_EVOLUTION_INVALID_RESPONSE', path: '$', hint: parsed.error || 'Invalid JSON.' }] }
                    : isEvolutionNoop(transaction) ? { ok: true, alreadyApplied: false }
                    : prepareDungeonMapTransaction({ lore, context: contextFor(site, currentLocation), transaction,
                        currentTime, frozenAreaIds: prompt.bubble.frozenAreaIds });
                if (committed.ok) break;
                const error = committed.errors?.[0];
                if (committed.retryable === false || attempt === 2) throw new MultihogStateError(error?.hint || 'Map Evolution transaction was rejected.',
                    error?.code || 'MAP_EVOLUTION_COMMIT_FAILED', 502, committed.errors);
                userPrompt = correctionPrompt({ ...prompt.options, priorOutput: raw, errors: committed.errors, attempt: attempt + 1 });
                repository.renewJobLease({ jobId: job.id, leaseToken: job.leaseToken, leaseMs: MAP_EVOLUTION_LEASE_MS });
            }
            loreOperations.push(...(committed.operations || []));
            Object.assign(expectedBookRevisions, committed.expectedBookRevisions || {});
            const elapsed = describeEvolutionTimeWindow(lastLabel, currentTime).elapsedMinutes;
            fired = stampEvolutionLastFired(fired, [site.entryId], currentTime);
            if (Number.isSafeInteger(nextDue[key]) && currentMinutes >= nextDue[key]) {
                delete nextDue[key];
                stateOperations.push({ type: 'set', path: 'mapEvolutionNextDueBySite', value: { ...nextDue } });
            }
            const backlog = appendEvolutionBacklogEntry(settings.mapEvolutionBacklogBySite, site.entryId, {
                kind: isEvolutionNoop(transaction) ? 'quiet' : 'commit', at: currentTime,
                elapsedMinutes: elapsed, operationId: committed.operationId || '',
                summary: summarizeEvolutionDigest(site.siteRoot, transaction)
                    || 'No material map change was committed.',
            });
            settings.mapEvolutionBacklogBySite = backlog;
            const siteDigest = summarizeEvolutionDigest(site.siteRoot, transaction);
            if (siteDigest) digest.push(siteDigest);
            if (!isEvolutionNoop(transaction) && !committed.alreadyApplied) {
                settings.mapEvolutionThreadsBySite = appendEvolutionThreads(settings.mapEvolutionThreadsBySite, site.entryId,
                    threadsFromMapTransaction(transaction, { at: currentTime, createdAssets: committed.createdAssets || [] }));
            }
            const compressed = await compressEvolutionThreads({ settings, siteRoot: site.siteRoot, siteId: site.entryId, request,
                collectText: input => collectText(provider, input) });
            if (compressed) settings.mapEvolutionThreadsBySite = compressed;
            settings.mapEvolutionWorldReportApplications = stampEvolutionReports(settings, site.entryId, rawOutcomes, pressures,
                { noop: isEvolutionNoop(transaction), digest: siteDigest, currentTime });
            stateOperations.push(
                { type: 'set', path: 'mapEvolutionLastFiredBySite', value: fired },
                { type: 'set', path: 'mapEvolutionBacklogBySite', value: backlog },
                { type: 'set', path: 'mapEvolutionThreadsBySite', value: settings.mapEvolutionThreadsBySite || {} },
                { type: 'set', path: 'mapEvolutionWorldReportApplications', value: settings.mapEvolutionWorldReportApplications },
            );
            repository.renewJobLease({ jobId: job.id, leaseToken: job.leaseToken, leaseMs: MAP_EVOLUTION_LEASE_MS });
            results.push({ siteRoot: site.siteRoot, entryId: site.entryId, trigger: manual ? 'manual' : trigger,
                changed: !isEvolutionNoop(transaction) && !committed.alreadyApplied,
                operationId: committed.operationId || null });
        }
    } catch (error) {
        if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || 'MAP_EVOLUTION_FAILED',
            error.status || 502, redactSecrets(error.details, secrets));
    }
    const writes = mapStateWrites(documents, stateOperations);
    if (manual?.timeAdvance) writes.push({ component: MULTIHOG_COMPONENTS.TRACKER,
        expectedRevision: manual.timeAdvance.expectedRevision,
        operations: [{ type: 'set', path: 'currentMemo', value: manual.timeAdvance.memo }] });
    return complete(repository, job, { changed: results.some(result => result.changed), sites: results,
        ...(manual?.timeAdvance ? { timeLabel: manual.timeAdvance.timeLabel } : {}),
        baselinedSites: selection.baseline.map(site => site.siteRoot) }, writes,
        loreOperations.length ? { operations: loreOperations, expectedBookRevisions,
            expectedScopeRevision: lore.getScopeState(scopeId).revision } : null, lore);
}

import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS, campaignComponentForKey } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import {
    findLatestDungeonLocation,
    formatDungeonMapForEvolution,
    listMappedSiteDocuments,
    normalizeDungeonLabel,
    pickActiveSiteForLocation,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import {
    appendEvolutionBacklogEntry,
    describeEvolutionBacklog,
    describeEvolutionTimeWindow,
    evolutionIntervalHoursForSettings,
    formatMapEvolutionRecentStory,
    isEvolutionNoop,
    pickSitesForEvolutionTick,
    resolvePlayerBubble,
    stampEvolutionLastFired,
    summarizeEvolutionDigest,
} from '../../public/scripts/extensions/multihog/map-evolution-lib.js';
import { DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-evolution-prompt.js';
import { extractCurrentTimeStr, parseInWorldTime } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { prepareDungeonMapTransaction } from './dungeon-map-context.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';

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
    for (const bookName of lore.listScopeBooks(scopeId)) {
        const book = lore.getBook(bookName);
        for (const site of listMappedSiteDocuments(book?.entries, bookName)) {
            const root = normalizeDungeonLabel(site.siteRoot);
            if (roots.has(root)) throw new MultihogStateError('More than one scoped map has this canonical site name.',
                'MAP_SITE_AMBIGUOUS', 409);
            roots.add(root);
            sites.push({ ...site, bookName, book, bookRevision: lore.getBookRevision(bookName) });
        }
    }
    return sites;
}

function lastMinutes(lastFiredBySite, siteRoot) {
    const label = asObject(lastFiredBySite)[normalizeDungeonLabel(siteRoot)];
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

function promptFor(site, settings, messages, currentLocation, currentTime, lastLabel) {
    const window = describeEvolutionTimeWindow(lastLabel, currentTime);
    const backlog = describeEvolutionBacklog(settings.mapEvolutionBacklogBySite, site.siteRoot, window.elapsedMinutes);
    const active = normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(
        pickActiveSiteForLocation([site], currentLocation)?.siteRoot,
    );
    const bubble = resolvePlayerBubble(site.document, currentLocation);
    return `EVOLVE THIS MAP\nExact site root: ${site.siteRoot}\nTrigger: scheduled\n\n`
        + `## EVOLUTION TIME WINDOW\nLast Evolved: ${window.lastEvolved}\nCurrent Time: ${window.currentTime}`
        + `\nElapsed: ${window.elapsed}\n\n## ACCUMULATED EVOLUTION BACKLOG\n${backlog.entries.length
            ? backlog.entries.map(row => `- ${row.at}: ${row.summary}`).join('\n')
            : 'None.'}\nRepresented elapsed: ${backlog.representedElapsed}\nQuiet elapsed: ${backlog.quietElapsed}`
        + `\n\n## PLAYER BUBBLE\n${active
            ? `The party is currently within ${site.siteRoot}. Frozen area IDs: ${bubble.frozenAreaIds.join(', ') || '(unresolved)'}.`
            : 'The party is not on this map. Frozen area IDs: none.'}`
        + `\n\n## CURRENT LOCATION\n${currentLocation || 'Unknown'}\n\n## CURRENT MAP\n${formatDungeonMapForEvolution(site.document, currentLocation)}`
        + `\n\n## RECENT STORY\n${formatMapEvolutionRecentStory(messages, settings) || '(none)'}`
        + '\n\nOutput only the required JSON object.';
}

/** Advance every due mapped site selected for this turn and persist its per-site clock. */
export async function executeMapEvolutionJob({ repository, chats, lore, job, provider, directories, readSecret }) {
    const run = getJobGenerationRun(repository, job);
    const settings = runtimeSettings(repository, run);
    const documents = Object.fromEntries([MULTIHOG_COMPONENTS.MAP, MULTIHOG_COMPONENTS.SCHEDULER]
        .map(component => [component, repository.getComponent('campaign', run.chatId, component)]));
    const stateOperations = [];
    const loreOperations = [];
    const expectedBookRevisions = {};
    if (settings.mapEvolutionEnabled === false || settings.routerEnabled === false) {
        return complete(repository, job, { changed: false, skipped: 'disabled' });
    }
    if (!isLocationMappingEnabled(settings)) {
        return complete(repository, job, { changed: false, skipped: 'location_mapping_off' });
    }
    if (!lore) throw new MultihogStateError('Lorebook repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const scopeId = String(settings.lorebookScopeId || run.chatId);
    const sites = mappedSites(lore, scopeId);
    if (!sites.length) return complete(repository, job, { changed: false, skipped: 'no_maps' });
    const messages = chats.getChat(run.chatId).messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    const currentTime = memoTime(settings);
    const currentMinutes = parseInWorldTime(currentTime);
    if (!currentTime || !Number.isFinite(currentMinutes) || currentMinutes < 0) {
        return complete(repository, job, { changed: false, skipped: 'time-unavailable' });
    }
    const currentRoot = pickActiveSiteForLocation(sites, currentLocation)?.siteRoot || '';
    let fired = asObject(settings.mapEvolutionLastFiredBySite);
    const intervalHoursFor = evolutionIntervalHoursForSettings(settings, currentRoot);
    const selection = pickSitesForEvolutionTick(sites, {
        scope: settings.mapEvolutionTickScope,
        count: settings.mapEvolutionTickCount,
        randomize: settings.mapEvolutionTickRandomize !== false,
        selectedRoots: settings.mapEvolutionSelectedRoots,
        currentRoot,
        currentMinutes,
        intervalHoursFor,
        lastFiredMinutesFor: root => lastMinutes(fired, root),
    });
    if (selection.baseline.length) {
        fired = stampEvolutionLastFired(fired, selection.baseline.map(site => site.siteRoot), currentTime);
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
    try {
        for (const site of selection.due) {
            const key = normalizeDungeonLabel(site.siteRoot);
            const lastLabel = fired[key] || '';
            const raw = await collectText(provider, {
                purpose: MAP_EVOLUTION_JOB_KIND, runId: run.id, jobId: job.id, profile, secrets,
                messages: [
                    { role: 'system', content: settings.mapEvolutionSystemPrompt || DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT },
                    { role: 'user', content: promptFor(site, settings, messages, currentLocation, currentTime, lastLabel) },
                ],
            });
            const parsed = parseMapArchitectResponse(raw);
            if (!parsed.value) throw new MultihogStateError(parsed.error || 'Map Evolution returned invalid JSON.',
                'MAP_EVOLUTION_INVALID_RESPONSE', 502);
            const transaction = { ...parsed.value };
            delete transaction.report_outcomes;
            let committed = { ok: true, alreadyApplied: false };
            if (!isEvolutionNoop(transaction)) {
                committed = prepareDungeonMapTransaction({
                    lore, context: contextFor(site, currentLocation), transaction, currentTime, scopeId,
                });
                loreOperations.push(...(committed.operations || []));
                Object.assign(expectedBookRevisions, committed.expectedBookRevisions || {});
                if (!committed.ok) throw new MultihogStateError(
                    committed.errors?.[0]?.hint || 'Map Evolution transaction was rejected.',
                    committed.errors?.[0]?.code || 'MAP_EVOLUTION_COMMIT_FAILED', 502, committed.errors);
            }
            const elapsed = describeEvolutionTimeWindow(lastLabel, currentTime).elapsedMinutes;
            fired = stampEvolutionLastFired(fired, [site.siteRoot], currentTime);
            const backlog = appendEvolutionBacklogEntry(settings.mapEvolutionBacklogBySite, site.siteRoot, {
                kind: isEvolutionNoop(transaction) ? 'quiet' : 'commit', at: currentTime,
                elapsedMinutes: elapsed, operationId: committed.operationId || '',
                summary: summarizeEvolutionDigest(site.siteRoot, transaction)
                    || 'No material map change was committed.',
            });
            settings.mapEvolutionBacklogBySite = backlog;
            stateOperations.push(
                { type: 'set', path: 'mapEvolutionLastFiredBySite', value: fired },
                { type: 'set', path: 'mapEvolutionBacklogBySite', value: backlog },
            );
            repository.renewJobLease({ jobId: job.id, leaseToken: job.leaseToken, leaseMs: MAP_EVOLUTION_LEASE_MS });
            results.push({ siteRoot: site.siteRoot, changed: !isEvolutionNoop(transaction), operationId: committed.operationId || null });
        }
    } catch (error) {
        if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || 'MAP_EVOLUTION_FAILED',
            error.status || 502, redactSecrets(error.details, secrets));
    }
    return complete(repository, job, { changed: results.some(result => result.changed), sites: results,
        baselinedSites: selection.baseline.map(site => site.siteRoot) }, mapStateWrites(documents, stateOperations),
        loreOperations.length ? { operations: loreOperations, expectedBookRevisions,
            expectedScopeRevision: lore.getScopeState(scopeId).revision } : null, lore);
}

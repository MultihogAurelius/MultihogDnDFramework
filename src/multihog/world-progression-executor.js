import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { buildDefaultSettings } from '../../public/scripts/extensions/multihog/src/state/defaults.js';
import { DEFAULT_WORLD_PROGRESSION_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/world-progression-prompt.js';
import { extractCurrentTimeStr, formatInWorldTime, parseInWorldTime } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { stripDungeonMapSection } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { selectWorldProgressionLocations, stampLocationAdvancement } from '../../public/scripts/extensions/multihog/world-progression-lib.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';

export const WORLD_PROGRESSION_JOB_KINDS = Object.freeze(['world-progression', 'world-progression-recheck']);
export const WORLD_PROGRESSION_LEASE_MS = 3 * 60 * 1000;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function settingsFor(repository, chatId) {
    const defaults = buildDefaultSettings();
    const parts = [
        repository.getComponent('global', 'current', MULTIHOG_COMPONENTS.GLOBAL_CONFIG).value,
        repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG).value,
        repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.TRACKER).value,
        repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.SCHEDULER).value,
        repository.getComponent('campaign', chatId, MULTIHOG_COMPONENTS.MAP).value,
    ];
    return Object.assign(defaults, ...parts.map(asObject));
}

function currentTime(settings) {
    const block = String(settings.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '';
    return extractCurrentTimeStr(block);
}

function complete(repository, job, output) {
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output });
}

function stamp(repository, run, job, periodLabel, selectedLocations) {
    const scheduler = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
    repository.commitComponent({
        scope: 'campaign', scopeId: run.chatId, component: MULTIHOG_COMPONENTS.SCHEDULER,
        expectedRevision: scheduler.revision, mutationId: `world-progression-watermark:${job.id}`,
        variantId: run.selectedVariantId,
        operations: [
            { type: 'set', path: 'worldProgressionLastFiredPeriodLabel', value: periodLabel },
            { type: 'set', path: 'worldProgressionLastFiredAtMinutes', value: parseInWorldTime(periodLabel) },
            { type: 'set', path: 'worldProgressionLocationLastAdvanced', value:
                stampLocationAdvancement(scheduler.value.worldProgressionLocationLastAdvanced, selectedLocations, periodLabel) },
        ],
    });
}

function locationDossiers(lore, catalog) {
    const rows = catalog.filter(row => String(row.category).toUpperCase() === 'LOC');
    const bodies = new Map(lore.readEntries(rows.map(row => row.id)).map(row => [row.id, row]));
    return rows.map(row => ({
        name: String(row.label || '').split(/\s*::\s*/)[0].trim(),
        aliases: [row.label, ...(row.keys || [])],
        text: stripDungeonMapSection(bodies.get(row.id)?.entry?.content || '').trim(),
        hasNarrativeLore: true,
    })).filter(row => row.name && row.text);
}

function recentNarrative(chats, run, lookback) {
    const messages = chats.getChat(run.chatId).messages || [];
    return messages.filter(message => !message.is_user && !message.is_system && String(message.mes || '').trim())
        .slice(-Math.max(0, Number(lookback) || 0))
        .map(message => String(message.mes).replace(/<details[^>]*>[\s\S]*?<\/details>/gi, '').trim())
        .filter(Boolean).join('\n\n');
}

/** Generate one due location-centric macro report and persist it as WORLD lore. */
export async function executeWorldProgressionJob({ repository, chats, lore, job, provider, directories, readSecret }) {
    const run = getJobGenerationRun(repository, job);
    const settings = settingsFor(repository, run.chatId);
    if (!settings.worldProgressionEnabled || settings.routerEnabled === false) {
        return complete(repository, job, { changed: false, skipped: 'disabled' });
    }
    const time = currentTime(settings);
    const nowMinutes = parseInWorldTime(time);
    if (!time || !Number.isFinite(nowMinutes) || nowMinutes < 0) {
        return complete(repository, job, { changed: false, skipped: 'time-unavailable' });
    }
    const lastLabel = String(settings.worldProgressionLastFiredPeriodLabel || '').trim();
    if (!lastLabel) {
        stamp(repository, run, job, formatInWorldTime(nowMinutes), []);
        return complete(repository, job, { changed: false, skipped: 'baseline' });
    }
    const lastMinutes = parseInWorldTime(lastLabel);
    const interval = Math.max(1, Number(settings.worldProgressionIntervalHours) || 24) * 60;
    if (!Number.isFinite(lastMinutes) || nowMinutes - lastMinutes < interval) {
        return complete(repository, job, { changed: false, skipped: 'not_due' });
    }
    if (!lore) throw new MultihogStateError('Lorebook repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const generationProfile = generationProfileFor(run, 'world-progression');
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const scopeId = String(settings.lorebookScopeId || run.chatId);
    const catalog = lore.catalog({ scopeId });
    const selected = selectWorldProgressionLocations(locationDossiers(lore, catalog), {
        count: settings.worldProgressionLocationsPerReport,
        lastAdvanced: settings.worldProgressionLocationLastAdvanced,
        randomize: settings.worldProgressionLocationRandomize !== false,
    });
    const locations = selected.map(row => row.name);
    const worldRows = catalog.filter(row => String(row.category).toUpperCase() === 'WORLD');
    const historical = lore.readEntries(worldRows.map(row => row.id))
        .slice(-(Number(settings.worldProgressionHistoryLookback) || worldRows.length || 1))
        .map(row => `### ${row.entry.comment || row.id}\n${row.entry.content || ''}`).join('\n\n');
    const periodLabel = formatInWorldTime(nowMinutes);
    const system = String(settings.worldProgressionSystemPrompt || DEFAULT_WORLD_PROGRESSION_SYSTEM_PROMPT)
        .replace(/\{periodLabel\}/g, periodLabel).replace(/\{wordTarget\}/g, '600');
    const user = `## DESIGNATED LOCATIONS\n${locations.map(name => `- ${name}`).join('\n') || '(none; write Wider Currents only)'}\n\n## LOCATION DOSSIERS\n${selected.map(row => `# ${row.name}\n${row.text}`).join('\n\n') || '(none)'}\n\n## HISTORICAL WORLD REPORTS\n${historical || 'None.'}\n\n## RECENT NARRATIVE\n${recentNarrative(chats, run, settings.worldProgressionLookback) || 'None.'}\n\nWrite the report for ${periodLabel}.`;
    let report = '';
    try {
        const profile = { ...generationProfile, config: { ...asObject(generationProfile.config), stream: false } };
        for await (const event of provider.dispatch({
            purpose: job.kind, runId: run.id, jobId: job.id, profile, secrets,
            messages: [
                { role: 'system', content: system }, { role: 'user', content: user },
            ],
        })) if (event.type === 'delta' && event.text) report += event.text;
    } catch (error) {
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || 'WORLD_PROGRESSION_FAILED',
            error.status || 502, redactSecrets(error.details, secrets));
    }
    if (!report.trim()) throw new MultihogStateError('World Progression returned no report.', 'WORLD_PROGRESSION_EMPTY', 502);
    const existingBook = catalog.find(row => String(row.category).toUpperCase() === 'WORLD')?.book;
    const book = existingBook || `${settings.routerCampaignPrefix || 'Campaign'}_World`;
    const scope = lore.getScopeState(scopeId);
    const keep = Math.max(1, Number(settings.worldProgressionKeepActive) || 1);
    const prior = worldRows.map(row => row.id);
    const activeWorldKeys = [...(keep > 1 ? prior.slice(-(keep - 1)) : []), '$created:0'];
    const result = lore.commitEntries({
        scopeId, mutationId: `world-progression:${job.id}`, expectedScopeRevision: scope.revision,
        variantId: run.selectedVariantId, chatId: run.chatId,
        operations: [{ op: 'create', book, category: 'WORLD', label: periodLabel,
            keys: ['world progression', 'world report', periodLabel.toLowerCase()], content: report.trim(),
            extensions: { rpgWorldProgression: { periodLabel, selectedLocations: locations } } }],
        scopeState: { ...scope.value, activeWorldKeys,
            campaignBooks: [...new Set([...(scope.value.campaignBooks || []), book])] },
    });
    stamp(repository, run, job, periodLabel, locations);
    return complete(repository, job, { changed: true, affectedIds: result.affectedIds,
        periodLabel, selectedLocations: locations, projection: result.projection });
}

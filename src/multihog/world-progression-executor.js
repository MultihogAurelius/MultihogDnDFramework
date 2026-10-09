import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { composeWorldProgressionSystemPrompt } from '../../public/scripts/extensions/multihog/world-progression-prompt.js';
import { extractCurrentTimeStr, formatInWorldTime, parseInWorldTime } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { buildWorldProgressionLocationDossiers, selectWorldProgressionLocations, stampLocationAdvancement } from '../../public/scripts/extensions/multihog/world-progression-lib.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { isWorldReportEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';
import { lorebookVisibleContent } from './lorebook-agent-context.js';

export const WORLD_PROGRESSION_JOB_KINDS = Object.freeze(['world-progression', 'world-progression-recheck']);
export const WORLD_PROGRESSION_LEASE_MS = 3 * 60 * 1000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function settingsFor(repository, run) {
    return generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
        MULTIHOG_COMPONENTS.SCHEDULER,
        MULTIHOG_COMPONENTS.MAP,
    ]);
}

function currentTime(settings) {
    const block = String(settings.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '';
    return extractCurrentTimeStr(block);
}

function complete(repository, job, output, componentWrites = []) {
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output, componentWrites });
}

function watermarkWrite(scheduler, periodLabel, selectedLocations) {
    return {
        component: MULTIHOG_COMPONENTS.SCHEDULER, expectedRevision: scheduler.revision,
        operations: [
            { type: 'set', path: 'worldProgressionLastFiredPeriodLabel', value: periodLabel },
            { type: 'set', path: 'worldProgressionLastFiredAtMinutes', value: parseInWorldTime(periodLabel) },
            { type: 'set', path: 'worldProgressionLocationLastAdvanced', value:
                stampLocationAdvancement(scheduler.value.worldProgressionLocationLastAdvanced, selectedLocations, periodLabel) },
        ],
    };
}

function locationContext(lore, catalog, settings) {
    const rows = catalog.filter(row => !isWorldReportEntry(row));
    const bodies = new Map(lore.readEntries(rows.map(row => row.id)).map(row => [row.id, row.entry]));
    const books = Object.create(null);
    for (const row of rows) {
        const entry = bodies.get(row.id);
        if (!entry) continue;
        // Book titles are display labels; row metadata determines the role.
        books[row.book] ??= { entries: {} };
        books[row.book].entries[row.id] = { ...entry, content: lorebookVisibleContent(entry.content),
            extensions: { ...entry.extensions, rpgCategory: row.category } };
    }
    return buildWorldProgressionLocationDossiers(books, { exclusionList: settings.worldProgressionExclusionList });
}

function recentNarrative(chats, run, lookback) {
    const count = Math.max(0, Number(lookback) || 0);
    if (!count) return '';
    const messages = chats.getChat(run.chatId).messages || [];
    return messages.filter(message => !message.is_user && !message.is_system && String(message.mes || '').trim())
        .slice(-count)
        .map(message => lorebookVisibleContent(String(message.mes)
            .replace(/<details[^>]*>[\s\S]*?<\/details>/gi, '').replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')))
        .filter(Boolean).join('\n\n');
}

/** Generate one due location-centric macro report and persist it as WORLD lore. */
export async function executeWorldProgressionJob({ repository, chats, lore, job, provider, directories, readSecret }) {
    const run = getJobGenerationRun(repository, job);
    const manual = run.mode === 'manual' ? run.promptSnapshot?.manualWorld : null;
    if (run.mode === 'manual' && !manual) throw new MultihogStateError(
        'The manual World Progression intent is missing.', 'MANUAL_WORLD_PLAN_REQUIRED', 409);
    const settings = settingsFor(repository, run);
    const scheduler = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
    if (!manual && (!settings.worldProgressionEnabled || settings.routerEnabled === false)) {
        return complete(repository, job, { changed: false, skipped: 'disabled' });
    }
    const time = currentTime(settings);
    const nowMinutes = parseInWorldTime(time);
    if (manual && repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER).revision !== manual.trackerRevision) {
        throw new MultihogStateError('The State Memo changed after the world report was queued.', 'REVISION_CONFLICT', 409);
    }
    if (!time || !Number.isFinite(nowMinutes) || nowMinutes < 0) {
        return complete(repository, job, { changed: false, skipped: 'time-unavailable' });
    }
    const lastLabel = String(settings.worldProgressionLastFiredPeriodLabel || '').trim();
    if (!manual && !lastLabel) {
        return complete(repository, job, { changed: false, skipped: 'baseline' },
            [watermarkWrite(scheduler, formatInWorldTime(nowMinutes), [])]);
    }
    const lastMinutes = parseInWorldTime(lastLabel);
    const interval = Math.max(1, Number(settings.worldProgressionIntervalHours) || 24) * 60;
    if (!manual && (!Number.isFinite(lastMinutes) || nowMinutes - lastMinutes < interval)) {
        return complete(repository, job, { changed: false, skipped: 'not_due' });
    }
    if (!lore) throw new MultihogStateError('Lorebook repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const generationProfile = generationProfileFor(run, 'world-progression');
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const scopeId = String(settings.lorebookScopeId || run.chatId);
    const scope = lore.getScopeState(scopeId);
    const scopeBooks = lore.listScopeBooks(scopeId);
    if (scopeBooks.length > 64) throw new MultihogStateError('World Progression scope exceeds the inspected-book limit.',
        'WORLD_PROGRESSION_CONTEXT_TOO_LARGE', 413);
    const expectedBookRevisions = Object.fromEntries(scopeBooks.map(name => [name, lore.getBookRevision(name)]));
    const expectedScopeBookIds = repository.database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ? ORDER BY lorebook_id')
        .all(scopeId).map(row => Number(row.lorebook_id));
    const componentChecks = [MULTIHOG_COMPONENTS.TRACKER, MULTIHOG_COMPONENTS.SCHEDULER, MULTIHOG_COMPONENTS.MAP,
        MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG].map(component => ({ component,
        expectedRevision: repository.getComponent('campaign', run.chatId, component).revision }));
    const catalog = lore.catalog({ scopeId });
    const context = locationContext(lore, catalog, settings);
    const selected = selectWorldProgressionLocations(context.dossiers, {
        count: settings.worldProgressionLocationsPerReport,
        lastAdvanced: settings.worldProgressionLocationLastAdvanced,
        randomize: settings.worldProgressionLocationRandomize !== false,
    });
    const locations = selected.map(row => row.name);
    const worldRows = catalog.filter(isWorldReportEntry)
        .sort((a, b) => Number(a.id.split(':')[1]) - Number(b.id.split(':')[1]));
    const historical = lore.readEntries(worldRows.map(row => row.id))
        .slice(-(Number(settings.worldProgressionHistoryLookback) || worldRows.length || 1))
        .map(row => `### ${row.entry.comment || row.id}\n${lorebookVisibleContent(row.entry.content)}`).join('\n\n');
    const periodLabel = manual?.periodLabel || formatInWorldTime(nowMinutes);
    const existingBook = worldRows[0]?.book;
    const preferredName = `${settings.routerCampaignPrefix || 'Campaign'}_World`;
    // A creation label does not grant ownership of a pre-existing book.
    // Scope-derived disambiguation is only a new display name, never a lookup rule.
    const book = existingBook || (lore.getBookRevision(preferredName) > 0
        ? `${preferredName} (${scopeId})` : preferredName);
    const existingTarget = repository.database.prepare(`SELECT b.id,
        (SELECT count(*) FROM scope_books s WHERE s.lorebook_id = b.id) AS scope_count,
        (SELECT count(*) FROM scope_books s WHERE s.lorebook_id = b.id AND s.scope_id = ?) AS owned
        FROM lorebooks b WHERE b.name = ? COLLATE NOCASE`).get(scopeId, book);
    if (existingTarget && (!existingTarget.owned || Number(existingTarget.scope_count) !== 1)) {
        throw new MultihogStateError('World Progression cannot write a foreign or shared report book.', 'WORLD_REPORT_SCOPE_CONFLICT', 409);
    }
    const writeBookRevisions = { ...expectedBookRevisions, [book]: existingTarget ? lore.getBookRevision(book) : 0 };
    const system = composeWorldProgressionSystemPrompt(settings, periodLabel, manual?.instruction || '');
    const user = `## DESIGNATED LOCATIONS\n${locations.map(name => `- ${name}`).join('\n') || '(none; write Wider Currents only)'}\n\n## LOCATION DOSSIERS\nNamed entities are read-only constraints, not simulation subjects.\n${selected.map(row => `# ${row.name}\n${row.text}`).join('\n\n') || '(none)'}\n\n## WIDER-WORLD CONTEXT\nUse only for regional or global pressures; do not advance named individuals.\n${context.globalContext}\n\n## HISTORICAL WORLD REPORTS\n${historical || 'None.'}\n\n## RECENT NARRATIVE\n${recentNarrative(chats, run, settings.worldProgressionLookback) || 'None.'}\n\nWrite the report for ${periodLabel}.`;
    let report = '', bytes = 0;
    try {
        const profile = { ...generationProfile, config: { ...asObject(generationProfile.config), stream: false } };
        for await (const event of provider.dispatch({
            purpose: job.kind, runId: run.id, jobId: job.id, profile, secrets,
            messages: [
                { role: 'system', content: system }, { role: 'user', content: user },
            ],
        })) {
            if (event.type === 'delta' && event.text) {
                bytes += Buffer.byteLength(event.text, 'utf8');
                if (bytes > MAX_RESPONSE_BYTES) throw new MultihogStateError('World Progression output exceeds the response limit.',
                    'WORLD_PROGRESSION_RESPONSE_TOO_LARGE', 502);
                report += event.text;
            }
            if (event.type === 'done' && ['length', 'max_tokens', 'content_filter'].includes(event.finishReason)) {
                throw new MultihogStateError('World Progression did not complete its report.', 'WORLD_PROGRESSION_INCOMPLETE', 502);
            }
        }
    } catch (error) {
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || 'WORLD_PROGRESSION_FAILED',
            error.status || 502, redactSecrets(error.details, secrets));
    }
    if (!report.trim()) throw new MultihogStateError('World Progression returned no report.', 'WORLD_PROGRESSION_EMPTY', 502);
    if (/\[\/?(?:CORE|MAP)\]/i.test(report)) throw new MultihogStateError(
        'World Progression reports cannot contain protected identity or map blocks.', 'WORLD_PROGRESSION_INVALID_REPORT', 502);
    const keep = Math.max(1, Number(settings.worldProgressionKeepActive) || 1);
    const prior = worldRows.map(row => row.id);
    const activeWorldKeys = [...(keep > 1 ? prior.slice(-(keep - 1)) : []), '$created:0'];
    const loreWrite = {
        expectedScopeRevision: scope.revision,
        expectedBookRevisions: writeBookRevisions,
        operations: [{ op: 'create', book, category: 'WORLD', label: periodLabel,
            keys: ['world progression', 'world report', periodLabel.toLowerCase()], content: report.trim(),
            extensions: { rpgWorldProgression: { periodLabel, selectedLocations: locations } } }],
        scopeState: { ...scope.value, activeWorldKeys,
            campaignBooks: [...new Set([...(scope.value.campaignBooks || []), book])] },
    };
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
        loreWrite, loreRepository: lore, componentWrites: [watermarkWrite(scheduler, periodLabel, locations)],
        componentChecks, loreChecks: { expectedScopeRevision: scope.revision, expectedBookRevisions, expectedScopeBookIds },
        output: { ok: true, periodLabel, selectedLocations: locations } });
}

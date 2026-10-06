import {
    applyCompressedThreadDigests, buildReportOutcomeStamps, estimateMapHistoryTokens,
    formatClosedThreadsForCompression, formatEvolutionThreadLine, normalizeMapEvolutionCompressThreshold,
    partitionCompressibleThreads, storedEvolutionThreads,
} from '../../public/scripts/extensions/multihog/map-evolution-lib.js';
import { normalizeDungeonLabel } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-evolution-compress-prompt.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import { normalizeWorldReportMetadata, selectPendingWorldReportsForLocation, WORLD_REPORT_METADATA_KEY }
    from '../../public/scripts/extensions/multihog/world-progression-lib.js';
import { MultihogStateError } from './errors.js';

export function scopedEvolutionReports(lore, scopeId) {
    const reports = [];
    for (const name of lore.listScopeBooks(scopeId)) {
        for (const [uid, entry] of Object.entries(lore.getBook(name)?.entries || {})) {
            if (!entry.extensions?.[WORLD_REPORT_METADATA_KEY]) continue;
            reports.push({ ...normalizeWorldReportMetadata(entry, name, uid), content: String(entry.content || '') });
        }
    }
    return reports;
}

export function pendingEvolutionReports(reports, settings, siteRoot) {
    return selectPendingWorldReportsForLocation(reports, siteRoot, {
        lookback: settings.mapEvolutionWorldReportLookback,
        applied: settings.mapEvolutionWorldReportApplications?.[normalizeDungeonLabel(siteRoot)] || {},
    });
}

export function stampEvolutionReports(settings, siteRoot, rawOutcomes, reports, { noop, digest, currentTime }) {
    const key = normalizeDungeonLabel(siteRoot);
    const applications = structuredClone(settings.mapEvolutionWorldReportApplications || {});
    const site = applications[key] || {};
    for (const outcome of buildReportOutcomeStamps(rawOutcomes, reports, { noop, digest })) {
        site[outcome.reportId] = { status: outcome.status, localDigest: outcome.localDigest, consideredAt: currentTime };
    }
    const keys = Object.keys(site);
    for (const id of keys.slice(0, Math.max(0, keys.length - 50))) delete site[id];
    applications[key] = site;
    return applications;
}

/** Compression prepares a replacement, never writes live state before the map job commits. */
export async function compressEvolutionThreads({ settings, siteRoot, request, collectText }) {
    const stored = storedEvolutionThreads(settings.mapEvolutionThreadsBySite, siteRoot);
    const { open, closed } = partitionCompressibleThreads(stored);
    const threshold = normalizeMapEvolutionCompressThreshold(settings.mapEvolutionCompressThreshold);
    const closedText = formatClosedThreadsForCompression(closed);
    const tokens = estimateMapHistoryTokens(closedText);
    if (settings.mapEvolutionCompressEnabled === false || closed.length < 2 || tokens < threshold) return null;
    const openText = open.map(entry => formatEvolutionThreadLine({ ...entry, status: 'open', compressed: false })).join('\n');
    const system = String(settings.mapEvolutionCompressSystemPrompt || DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT);
    let error = '';
    for (let attempt = 0; attempt < 2; attempt++) {
        const raw = await collectText({ ...request, purpose: 'map-evolution-compress',
            profile: { ...request.profile, config: { ...request.profile.config,
                max_tokens: Math.max(1000, Math.min(8000, Number(settings.mapEvolutionMaxTokens) || 4000)) } },
            messages: [{ role: 'system', content: system + (attempt ? `\nPrevious digest JSON was invalid: ${error}` : '') },
                { role: 'user', content: `SITE: ${siteRoot}\n\nOPEN THREADS — keep these verbatim.\n${openText || '(none)'}
\nCLOSED / RESOLVED / TRANSFORMED EVENTS AND PRIOR DIGESTS — only compress this pool (${tokens} estimated tokens; threshold ${threshold}):
${closedText}\n\nReturn JSON only.` }] });
        const parsed = parseMapArchitectResponse(raw);
        const value = parsed.value;
        const rows = Array.isArray(value?.digests) ? value.digests : Array.isArray(value) ? value
            : typeof value?.summary === 'string' ? [value] : [];
        const digests = rows.map(row => typeof row === 'string' ? { at: 'Compressed history', summary: row }
            : { at: String(row?.at || row?.span || '').trim(), summary: String(row?.summary || row?.cause || '').trim() })
            .filter(row => row.summary).slice(0, 6);
        if (digests.length) return applyCompressedThreadDigests(settings.mapEvolutionThreadsBySite, siteRoot, digests);
        error = parsed.error || 'No valid digests.';
    }
    throw new MultihogStateError('Map Evolution returned invalid history compression.', 'MAP_EVOLUTION_COMPRESSION_INVALID', 502);
}

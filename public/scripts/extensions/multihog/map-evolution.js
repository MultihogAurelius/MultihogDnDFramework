/** Map Evolution UI intent only. SQLite jobs own prompts, maps and clocks. */
import { getSettings } from './state-manager.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import { submitEvolutionTask, stopEvolutionTask } from '../../chat-submission-service.js';
import { isLocationMappingEnabled } from './src/state/section-enabled.js';
import { annotateEvolutionSitePresence } from './map-evolution-lib.js';
import { normalizeDungeonLabel, normalizeMapSiteKind, pickActiveSiteForLocation } from './dungeon-reality.js';
import { loadAllMappedSiteContexts } from './router.js';

export {
    appendEvolutionBacklogEntry,
    appendEvolutionThreads,
    buildReportOutcomeStamps,
    describeEvolutionBacklog,
    describeEvolutionThreads,
    describeEvolutionTimeWindow,
    filterSitesByRoots,
    formatEvolutionElapsedMinutes,
    normalizeEvolutionTickScope,
    pickSitesForEvolutionTick,
    resolvePlayerBubble,
    siteEvolutionDue,
    summarizeEvolutionDigest,
    threadsFromMapTransaction,
} from './map-evolution-lib.js';

let pending = false;
export function isMapEvolutionRunning() { return pending; }
export function stopMapEvolutionPass() {
    return stopEvolutionTask().catch(error => console.warn('[Multihog] Map Evolution could not be stopped:', error));
}

/** Capture immutable targets before handing this manual task to the core controller. */
export async function runMapEvolutionPass({ trigger = 'manual', isManual = false, siteRoots = null,
    directInstruction = '', lookback = null, periodLabel = '', advanceMinutes = 0, historyGroupId = null } = {}) {
    if (trigger !== 'manual' && !isManual) return { ok: false, code: 'SERVER_PIPELINE_REQUIRED',
        error: 'Scheduled Evolution belongs to the server turn pipeline.' };
    if (periodLabel) return { ok: false, code: 'MAP_TIME_OVERRIDE_UNSUPPORTED',
        error: 'Change the committed campaign time before running Evolution.' };
    if (pending) return { ok: false, skipped: 'busy' };
    if (!isLocationMappingEnabled(getSettings())) return { ok: false, skipped: 'location_mapping_off' };
    const identity = getChatIdentity(), signal = getChatViewSignal();
    if (identity.state !== 'loaded') return { ok: false, code: 'LOAD_TOKEN_REQUIRED', error: 'Load a chat first.' };
    pending = true;
    try {
        const loaded = await loadAllMappedSiteContexts();
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return { ok: false, skipped: 'detached' };
        const sites = loaded?.sites || [];
        const active = pickActiveSiteForLocation(sites, loaded?.currentLocation || '');
        const roots = Array.isArray(siteRoots) ? siteRoots : active ? [active.siteRoot] : [];
        const selected = roots.map(root => sites.find(site => normalizeDungeonLabel(site.siteRoot) === normalizeDungeonLabel(root)));
        if (!selected.length || selected.some(site => !site?.entryId)) return { ok: false, code: 'MAP_SITE_REQUIRED',
            error: 'Select an existing mapped site in this campaign.' };
        const result = await submitEvolutionTask({ siteIds: [...new Set(selected.map(site => site.entryId))],
            instruction: String(directInstruction || ''), lookback, advanceMinutes, historyGroupId });
        if (result.detached) return { ...result, ok: false, skipped: 'detached' };
        const output = result.jobResults?.find(job => job.kind === 'map-evolution')?.output || {};
        const results = output.sites || [];
        return { ...result, ok: result.status === 'finalized', results, timeLabel: output.timeLabel,
            applied: results.filter(site => site.changed).length, noops: results.filter(site => !site.changed).length,
            failed: result.status === 'finalized' ? 0 : 1, skipped: output.skipped,
            error: result.status === 'finalized' ? undefined : 'Map Evolution was stopped.' };
    } catch (error) { return { ok: false, code: error.code, error: error.message || 'Map Evolution failed.' }; }
    finally { pending = false; }
}

/** Compact mapped-site list for settings checklists and the on-demand picker. */
export async function listMappedEvolutionSites() {
    if (getChatIdentity().state !== 'loaded' || !isLocationMappingEnabled(getSettings())) return [];
    const loaded = await loadAllMappedSiteContexts();
    const annotated = annotateEvolutionSitePresence(loaded?.sites || [], loaded?.currentLocation || '');
    return annotated.sites.map(site => ({
        siteRoot: site.siteRoot, entryId: site.entryId, kind: normalizeMapSiteKind(site.document?.kind),
        hostSite: String(site.document?.hostSite || '').trim(), current: !!site.current,
    }));
}

/** Reload one mapped site after an acknowledged on-demand Evolution pass. */
export async function loadMappedEvolutionSite(siteRoot) {
    if (getChatIdentity().state !== 'loaded' || !isLocationMappingEnabled(getSettings())) return null;
    const wanted = normalizeDungeonLabel(siteRoot);
    if (!wanted) return null;
    const loaded = await loadAllMappedSiteContexts();
    const site = (loaded?.sites || []).find(candidate => normalizeDungeonLabel(candidate.siteRoot) === wanted);
    return site ? { siteRoot: site.siteRoot, kind: normalizeMapSiteKind(site.document?.kind), document: site.document } : null;
}

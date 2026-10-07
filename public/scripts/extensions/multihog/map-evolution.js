/** Map Evolution UI intent only. SQLite jobs own prompts, maps and clocks. */
import { readStateComponent } from './src/state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import { submitEvolutionTask, stopEvolutionTask } from '../../chat-submission-service.js';
import { isLocationMappingEnabled } from './src/state/section-enabled.js';
import { evolutionSiteId } from './map-evolution-lib.js';
import { annotateEvolutionSitePresence } from './map-evolution-lib.js';
import { normalizeMapSiteKind, pickActiveSiteForLocation } from './dungeon-reality.js';
import { loadAllMappedSiteContexts } from './router.js';

export {
    appendEvolutionBacklogEntry,
    appendEvolutionThreads,
    buildReportOutcomeStamps,
    describeEvolutionBacklog,
    describeEvolutionThreads,
    describeEvolutionTimeWindow,
    filterSitesByIds,
    formatEvolutionElapsedMinutes,
    normalizeEvolutionTickScope,
    pickSitesForEvolutionTick,
    resolvePlayerBubble,
    siteEvolutionDue,
    summarizeEvolutionDigest,
    threadsFromMapTransaction,
} from './map-evolution-lib.js';

let pending = false;
function mappingEnabled() {
    const global = readStateComponent('global-config', { fields: ['enabled', 'customSyspromptLibrary'] }).value;
    const campaign = readStateComponent('campaign-config', { fields: ['syspromptModules'] }).value;
    return isLocationMappingEnabled({ enabled: global.enabled, customSyspromptLibrary: global.customSyspromptLibrary,
        syspromptModules: campaign.syspromptModules });
}
export function isMapEvolutionRunning() { return pending; }
export function stopMapEvolutionPass() {
    return stopEvolutionTask().catch(error => console.warn('[Multihog] Map Evolution could not be stopped:', error));
}

/** Capture immutable targets before handing this manual task to the core controller. */
export async function runMapEvolutionPass({ trigger = 'manual', isManual = false, siteRoots = null,
    directInstruction = '', lookback = null, periodLabel = '', advanceMinutes = 0, historyGroupId = null, siteIds = null } = {}) {
    if (trigger !== 'manual' && !isManual) return { ok: false, code: 'SERVER_PIPELINE_REQUIRED',
        error: 'Scheduled Evolution belongs to the server turn pipeline.' };
    if (periodLabel) return { ok: false, code: 'MAP_TIME_OVERRIDE_UNSUPPORTED',
        error: 'Change the committed campaign time before running Evolution.' };
    if (siteRoots != null || (siteIds != null && (!Array.isArray(siteIds)
        || siteIds.some(id => !evolutionSiteId(id)) || new Set(siteIds).size !== siteIds.length))) {
        return { ok: false, code: 'MAP_SITE_ID_REQUIRED', error: 'Use distinct immutable map entry IDs.' };
    }
    if (pending) return { ok: false, skipped: 'busy' };
    const identity = getChatIdentity(), signal = getChatViewSignal();
    if (identity.state !== 'loaded') return { ok: false, code: 'LOAD_TOKEN_REQUIRED', error: 'Load a chat first.' };
    if (!mappingEnabled()) return { ok: false, skipped: 'location_mapping_off' };
    pending = true;
    try {
        const loaded = await loadAllMappedSiteContexts();
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return { ok: false, skipped: 'detached' };
        const sites = loaded?.sites || [];
        const active = pickActiveSiteForLocation(sites, loaded?.currentLocation || '');
        const ids = Array.isArray(siteIds) ? siteIds : active ? [active.entryId] : [];
        const selected = ids.map(id => sites.find(site => site.entryId === id));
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
    if (getChatIdentity().state !== 'loaded' || !mappingEnabled()) return [];
    const identity = getChatIdentity(), signal = getChatViewSignal();
    const loaded = await loadAllMappedSiteContexts();
    if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return [];
    const annotated = annotateEvolutionSitePresence(loaded?.sites || [], loaded?.currentLocation || '');
    return annotated.sites.map(site => ({
        siteRoot: site.siteRoot, entryId: site.entryId, kind: normalizeMapSiteKind(site.document?.kind),
        hostSite: String(site.document?.hostSite || '').trim(), current: !!site.current,
    }));
}

/** Reload one mapped site after an acknowledged on-demand Evolution pass. */
export async function loadMappedEvolutionSite(siteId) {
    if (getChatIdentity().state !== 'loaded' || !mappingEnabled()) return null;
    const identity = getChatIdentity(), signal = getChatViewSignal();
    const wanted = evolutionSiteId(siteId);
    if (!wanted) return null;
    const loaded = await loadAllMappedSiteContexts();
    if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return null;
    const site = (loaded?.sites || []).find(candidate => candidate.entryId === wanted);
    return site ? { entryId: site.entryId, siteRoot: site.siteRoot, kind: normalizeMapSiteKind(site.document?.kind), document: site.document } : null;
}

/**
 * Map Evolution testing ground — time, entities, and independent ticks
 * without playing through a campaign. Logic lives here; the popup UI is
 * src/ui/panel/panel-map-evolution-debug.js.
 */
import { generateUuid } from '../../multihog/uuid.js';
import { commitEvolutionSandboxCommand, loadEvolutionHistory, changeEvolutionHistory, readStateComponent } from './src/state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import {
    extractCurrentTimeStr,
    parseInWorldTime,
    replaceMemoCurrentTime,
} from './memo-processor.js';
import { formatCurrentCampaignTime as formatInWorldTime } from '../../multihog/campaign-time.js';
import {
    MAP_ASSET_KINDS,
    normalizeMapSiteKind,
} from './dungeon-reality.js';
import {
    describeEvolutionBacklog,
    describeEvolutionMemoryUsage,
    describeEvolutionThreads,
    describeEvolutionTimeWindow,
    MAX_MAP_EVOLUTION_THREADS,
} from './map-evolution-lib.js';
import {
    isRouterRunning,
} from './router.js';
import { readCampaignMaps } from '../../multihog/campaign-lore-views.js';
import {
    isMapEvolutionRunning,
    listMappedEvolutionSites,
    runMapEvolutionPass,
} from './map-evolution.js';
import { isUpdaterTaskRunning as isMapUpdaterRunning } from '../../chat-submission-service.js';

export { MAP_ASSET_KINDS, replaceMemoCurrentTime };


export function currentCampaignTimeLabel(memo = readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo) {
    const match = String(memo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
    return match ? extractCurrentTimeStr(match[1]) : '';
}

export function currentCampaignTimeMinutes(memo = readStateComponent('tracker', { fields: ['currentMemo'] }).value.currentMemo) {
    const label = currentCampaignTimeLabel(memo);
    const minutes = parseInWorldTime(label);
    return minutes != null && Number.isFinite(minutes) && minutes >= 0 ? minutes : -1;
}


export async function setCampaignTimeLabel(timeLabel) {
    const label = String(timeLabel || '').trim();
    if (!label) return { ok: false, error: 'Supply an in-world time label.' };
    const minutes = parseInWorldTime(label);
    if (minutes == null || !Number.isFinite(minutes) || minutes < 0) {
        return { ok: false, error: `Could not parse in-world time: ${label}` };
    }
    const formatted = formatInWorldTime(minutes);
    try { return await commitEvolutionSandboxCommand({ type: 'set-time', timeLabel: formatted }); }
    catch (error) { return { ok: false, error: error.message }; }
}

export async function advanceCampaignTime(deltaMinutes) {
    const delta = Math.floor(Number(deltaMinutes) || 0);
    if (!Number.isFinite(delta) || delta === 0) {
        return { ok: false, error: 'Advance time by a non-zero number of in-world minutes.' };
    }
    try { return await commitEvolutionSandboxCommand({ type: 'advance-time', minutes: delta }); }
    catch (error) { return { ok: false, error: error.message }; }
}

export async function describeEvolutionSandbox(siteId = '') {
    const identity = getChatIdentity(), signal = getChatViewSignal();
    const { value: configuration } = readStateComponent('global-config', { fields: ['mapEvolutionCompressThreshold', 'mapEvolutionCompressEnabled'] });
    const { value: scheduler } = readStateComponent('scheduler', { fields: ['mapEvolutionLastFiredBySite'] });
    const { value: maps } = readStateComponent('map', { fields: ['mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite'] });
    const { value: tracker } = readStateComponent('tracker', { fields: ['currentMemo'] });
    const sites = await listMappedEvolutionSites();
    const history = await loadEvolutionHistory();
    const wanted = siteId || sites.find(site => site.current)?.entryId || sites[0]?.entryId || '';
    const loaded = wanted ? await readCampaignMaps() : null;
    if (signal.aborted || getChatIdentity().chatId !== identity.chatId) {
        throw new Error('The Evolution campaign changed while reading the Testing Ground.');
    }
    const site = (loaded?.sites || []).find(candidate =>
        candidate.entryId === wanted,
    );
    const timeLabel = currentCampaignTimeLabel(tracker.currentMemo);
    const timeWindow = describeEvolutionTimeWindow(
        scheduler.mapEvolutionLastFiredBySite?.[site?.entryId],
        timeLabel,
    );
    return {
        history,
        timeLabel,
        minutes: currentCampaignTimeMinutes(tracker.currentMemo),
        sites,
        siteId: site?.entryId || wanted,
        siteRoot: site?.siteRoot || wanted,
        kind: site ? normalizeMapSiteKind(site.document?.kind) : '',
        document: site?.document || null,
        timeWindow,
        backlog: describeEvolutionBacklog(maps.mapEvolutionBacklogBySite, site?.entryId, timeWindow.elapsedMinutes),
        threads: describeEvolutionThreads(maps.mapEvolutionThreadsBySite, site?.entryId, {
            lookback: MAX_MAP_EVOLUTION_THREADS,
        }),
        lastEvolved: scheduler.mapEvolutionLastFiredBySite?.[site?.entryId] || 'Never',
        memory: describeEvolutionMemoryUsage(
            maps.mapEvolutionThreadsBySite,
            maps.mapEvolutionBacklogBySite,
            site?.entryId,
            {
                threshold: configuration.mapEvolutionCompressThreshold,
                compressEnabled: configuration.mapEvolutionCompressEnabled !== false,
            },
        ),
    };
}

function debugOperationId() {
    return `debug-${generateUuid()}`;
}

async function commitSandboxCommand(siteId, command) {
    const identity = getChatIdentity(), signal = getChatViewSignal();
    try {
        const loaded = await readCampaignMaps();
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return { ok: false, skipped: 'detached' };
        const site = (loaded?.sites || []).find(candidate =>
            candidate.entryId === siteId);
        if (!site?.entryId) return { ok: false, error: 'Select an existing scoped map.' };
        const result = await commitEvolutionSandboxCommand(command,
            { chatId: identity.chatId, siteId: site.entryId, expectedBookRevision: site.bookRevision });
        return result.detached ? { ...result, ok: false, skipped: 'detached' } : result;
    } catch (error) { return { ok: false, error: error.message }; }
}

async function commitSandboxTransaction(siteId, transaction) {
    return commitSandboxCommand(siteId, { type: 'map-transaction', transaction });
}

export async function debugAddAsset({
    siteId,
    name,
    kind = 'CREATURE',
    location,
    state = 'ACTIVE',
    knowledge = 'UNREVEALED',
    faction = '',
    detail = '',
    count,
    cause,
    actor = '',
} = {}) {
    const causeText = String(cause || '').trim();
    if (!String(name || '').trim()) return { ok: false, error: 'Name is required.' };
    if (!String(location || '').trim()) return { ok: false, error: 'Location (area id) is required.' };
    if (!causeText) return { ok: false, error: 'Cause is required.' };
    const operation = {
        op: 'ADD_ASSET',
        evidence: 'CONFIRMED',
        name: String(name).trim(),
        kind,
        location: String(location).trim(),
        state,
        knowledge,
        detail: String(detail || '').trim(),
        origin: 'DEBUG_SANDBOX',
        cause: causeText,
    };
    const parsedCount = Math.floor(Number(count));
    if (Number.isFinite(parsedCount) && parsedCount >= 1) operation.count = parsedCount;
    if (faction) operation.faction = String(faction).trim();
    if (actor) operation.actor = String(actor).trim();
    if (['DEAD', 'DESTROYED'].includes(String(state).toUpperCase()) && !operation.actor) {
        return { ok: false, error: 'DEAD/DESTROYED requires an actor (party, asset id, or off-map name).' };
    }
    return commitSandboxTransaction(siteId, {
        operation_id: debugOperationId(name),
        operations: [operation],
        chronicles: [],
    });
}

export async function debugSetAsset({
    siteId,
    assetId,
    state,
    detail,
    count,
    cause,
    actor = '',
    threadStatus = '',
} = {}) {
    const causeText = String(cause || '').trim();
    if (!String(assetId || '').trim()) return { ok: false, error: 'Asset id is required.' };
    if (!causeText) return { ok: false, error: 'Cause is required.' };
    const operation = {
        op: 'SET_ASSET',
        evidence: 'CONFIRMED',
        asset_id: String(assetId).trim(),
        cause: causeText,
    };
    if (state) operation.state = state;
    if (detail != null && detail !== '') operation.detail = String(detail);
    const parsedCount = Math.floor(Number(count));
    if (Number.isFinite(parsedCount) && parsedCount >= 1) operation.count = parsedCount;
    if (actor) operation.actor = String(actor).trim();
    if (threadStatus) operation.thread_status = threadStatus;
    if (['DEAD', 'DESTROYED'].includes(String(state || '').toUpperCase()) && !operation.actor) {
        return { ok: false, error: 'DEAD/DESTROYED requires an actor (party, asset id, or off-map name).' };
    }
    return commitSandboxTransaction(siteId, {
        operation_id: debugOperationId(assetId),
        operations: [operation],
        chronicles: [],
    });
}

export function evolutionAgentsBusy() {
    return isRouterRunning() || isMapUpdaterRunning() || isMapEvolutionRunning();
}

export async function debugRunEvolution(siteId) {
    if (evolutionAgentsBusy()) return { ok: false, skipped: 'busy', error: 'An agent is already running.' };
    const root = String(siteId || '').trim();
    if (!root) return { ok: false, error: 'Pick a mapped site.' };
    return runMapEvolutionPass({ trigger: 'manual', isManual: true, siteIds: [root] });
}

async function runSimulateTicks({
    siteId,
    ticks = 1,
    hoursPerTick = 0,
    onTick = null,
} = {}) {
    const root = String(siteId || '').trim();
    if (!root) return { ok: false, error: 'Pick a mapped site.' };
    const count = Math.max(1, Math.min(20, Math.floor(Number(ticks) || 1)));
    const hours = Math.max(1, Math.floor(Number(hoursPerTick) || Number(readStateComponent('global-config',
        { fields: ['mapEvolutionIntervalHours'] }).value.mapEvolutionIntervalHours) || 8));
    const results = [];
    const historyGroupId = generateUuid();
    const identity = getChatIdentity(), signal = getChatViewSignal();
    for (let index = 0; index < count; index++) {
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) {
            return { ok: false, skipped: 'detached', error: 'The simulation campaign is no longer open.', results };
        }
        if (evolutionAgentsBusy()) {
            return { ok: false, skipped: 'busy', error: 'An agent is already running.', results };
        }
        const evolved = await runMapEvolutionPass({ trigger: 'manual', isManual: true,
            siteIds: [root], advanceMinutes: hours * 60, historyGroupId });
        results.push({ timeLabel: evolved?.timeLabel, evolved });
        if (typeof onTick === 'function') {
            onTick({ index, count, timeLabel: evolved?.timeLabel, phase: 'evolved', evolved });
        }
        if (!evolved?.ok) {
            return { ok: false, skipped: evolved?.skipped, error: evolved?.error || 'Evolution tick failed.',
                failedTick: index + 1, results };
        }
    }
    return { ok: true, ticks: count, hoursPerTick: hours, results };
}

/**
 * Advance in-world time by the configured interval (or a supplied hour count)
 * and run Map Evolution that many times. This is the simulation loop.
 */
export async function debugSimulateTicks({
    siteId,
    ticks = 1,
    hoursPerTick = 0,
    onTick = null,
} = {}) {
    const root = String(siteId || '').trim();
    if (!root) return { ok: false, error: 'Pick a mapped site.' };
    if (evolutionAgentsBusy()) return { ok: false, skipped: 'busy', error: 'An agent is already running.' };
    const count = Math.max(1, Math.min(20, Math.floor(Number(ticks) || 1)));
    const hours = Math.max(1, Math.floor(Number(hoursPerTick) || Number(readStateComponent('global-config',
        { fields: ['mapEvolutionIntervalHours'] }).value.mapEvolutionIntervalHours) || 8));
    return runSimulateTicks({ siteId: root, ticks: count, hoursPerTick: hours, onTick });
}

async function restoreEvolutionPass(action) {
    if (evolutionAgentsBusy()) return { ok: false, skipped: 'busy', error: 'An agent is already running.' };
    const identity = getChatIdentity(), signal = getChatViewSignal();
    try {
        const history = await loadEvolutionHistory();
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) return { ok: false, skipped: 'detached' };
        const target = action === 'undo' ? history.find(row => !row.undone) : [...history].reverse().find(row => row.undone);
        if (!target) return { ok: false, error: action === 'undo' ? 'No Evolution pass to undo.' : 'No Evolution pass to redo.' };
        return await changeEvolutionHistory(action, target);
    } catch (error) { return { ok: false, error: error.message, code: error.code }; }
}

export async function debugUndoLastEvolutionPass() { return restoreEvolutionPass('undo'); }
export async function debugRedoLastEvolutionPass() { return restoreEvolutionPass('redo'); }

/**
 * Wipe this site's Evolution backlog, causal threads, and considered World
 * Report bookkeeping. Map occupancy and Last Evolved clocks stay put.
 */
export async function debugClearEvolutionHistory(siteId) {
    const root = String(siteId || '').trim();
    if (!root) return { ok: false, error: 'Pick a mapped site.' };
    return commitSandboxCommand(root, { type: 'clear-memory' });
}

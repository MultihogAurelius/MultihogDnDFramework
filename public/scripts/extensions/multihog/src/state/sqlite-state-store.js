import { appStateClient } from '../../../../app-state-client.js';
import { buildDefaultSettings, FACTORY_SETTINGS_VERSION } from './defaults.js';
import { getFactoryCartridgePayload } from './factory-and-diff.js';

/** Fields owned by the active campaign document. */
export const CAMPAIGN_STATE_KEYS = Object.freeze([
    'currentMemo', 'combatDefeatedUi', 'memoHistory', 'dungeonMapHistory', 'lastDelta',
    'customPortraits', 'customLocationImages', 'modules', 'blockOrder', 'stockPrompts',
    'quests', 'historyIndex', 'routerCampaignPrefix', 'routerLookback', 'routerLastRunChatLength',
    'routerLastRunAt', 'mapUpdaterLastRunChatLength', 'mapUpdaterLastRunAt',
    'mapUpdaterLastSiteRoot', 'mapUpdaterPendingExitRoot', 'mapEvolutionLastFiredBySite',
    'mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite', 'dungeonMapRevealAll',
    'mapEvolutionLastSiteRoot', 'mapEvolutionPendingExitRoot', 'mapEvolutionTickScope',
    'mapEvolutionTickCount', 'mapEvolutionTickRandomize', 'mapEvolutionSelectedRoots',
    'mapEvolutionIntervalHoursBySite', 'mapEvolutionWorldReportLookback',
    'mapEvolutionWorldReportApplications', 'pcCharacterBlockSeeded', 'routerDirectPrompt',
    'routerDirectLookback', 'stateTrackerDirectPrompt', 'mapUpdaterDirectPrompt',
    'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen', 'mapEvolutionDirectPrompt',
    'mapEvolutionDirectLookback', 'mapArchitectDirectPrompt', 'mapArchitectDirectLookback',
    'routerDefaultPosition', 'routerDefaultDepth', 'routerDefaultOrder', 'routerDefaultRole',
    'loreInjectionPosition', 'loreInjectionDepth', 'loreInjectionRole', 'worldProgressionLookback',
    'worldProgressionHistoryLookback', 'worldProgressionInjectionPosition',
    'worldProgressionInjectionDepth', 'worldProgressionInjectionRole',
    'worldProgressionLocationsPerReport', 'worldProgressionLocationRandomize',
    'worldProgressionLocationLastAdvanced', 'worldProgressionSkeletonFactions',
    'worldProgressionSkeletonLocations', 'worldProgressionSkeletonConflicts',
    'worldProgressionLastFiredAtMinutes', 'worldProgressionLastFiredPeriodLabel',
    'worldProgressionSkeletonAtmosphereSummary', 'worldProgressionSkeletonAtmosphereLookback',
    'worldProgressionSkeletonUseExisting', 'worldProgressionSkeletonUseLorebooks',
    'worldProgressionSkeletonLorebookFilter', 'worldProgressionSkeletonLorebookOnly',
    'worldProgressionConsolidateEnabled', 'worldProgressionConsolidateInterval',
    'worldProgressionExclusionList', 'use24hTime', 'useDdMmYyFormat', 'initialDate',
    'initialTime', 'npcRelationshipMax', 'npcRelationshipValues', 'npcRelationshipLog',
    'setup', 'lorebookScopeId', 'lastImmersionSceneArtPath',
    'lastImmersionSceneArtChatLen', 'playerCharacter', 'dungeonReality', 'adventureCompanion',
]);

/** Fields whose sole persistent authority is lorebooks.sqlite3 scope_state. */
export const LORE_SCOPE_STATE_KEYS = Object.freeze([
    'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys',
    'campaignBooks', 'routerLog',
]);

const RETIRED_LOCAL_KEYS = Object.freeze([
    'rpg_tracker_memo_recovery_v1', 'rpg_tracker_recovery_browser_id_v1',
    'rpg_tracker_module_schema_backup', 'rpg_tracker_deleted_custom_tags',
    'rpg_tracker_critical_settings_backup', 'rpg_tracker_main_sysprompt_backup',
    'rpg_tracker_realtime_visualization_disabled', 'rpg_tracker_companion_by_chat_v1',
]);

let settingsRoot;
let moduleName;
let activeCampaignId = '';
let globalRevision = 0;
let campaignRevision = 0;
let globalSerialized = '';
let campaignSerialized = '';
let globalQueue = Promise.resolve();
let campaignQueue = Promise.resolve();
let pendingSnapshot = null;
let drainPromise = null;
let removeStartupReadyListener = null;
let dirty = false;
let failed = null;
let statusListener = () => {};
const managedMedia = new Map();

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function sparseDiff(value, defaults) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return JSON.stringify(value) === JSON.stringify(defaults) ? undefined : clone(value);
    }
    const result = {};
    for (const [key, item] of Object.entries(value)) {
        if (JSON.stringify(item) !== JSON.stringify(defaults?.[key])) result[key] = clone(item);
    }
    return Object.keys(result).length ? result : undefined;
}

function applyTopLevelOverrides(defaults, stored) {
    const result = clone(defaults);
    for (const [key, value] of Object.entries(stored || {})) {
        if (key === 'factoryVersion' || key === 'customizedPaths') continue;
        result[key] = clone(value);
    }
    return result;
}

function collectCustomizedPaths(value, prefix = '') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return prefix ? [prefix] : [];
    const entries = Object.entries(value);
    if (!entries.length) return prefix ? [prefix] : [];
    return entries.flatMap(([key, child]) => collectCustomizedPaths(child, prefix ? `${prefix}.${key}` : key));
}

function sparseCartridges(cartridges) {
    const factory = getFactoryCartridgePayload();
    return (Array.isArray(cartridges) ? cartridges : []).slice(0, 32).map(cartridge => ({
        ...clone(cartridge),
        payload: sparseDiff(cartridge?.payload || {}, factory) || {},
    }));
}

export function splitRuntimeState(settings) {
    const global = clone(settings || {});
    const campaign = {};
    for (const key of ['chatStates', 'chatStateProjectionOwner', '_persistence', 'memoPersistedAt', 'memoPersistedBy']) {
        delete global[key];
    }
    for (const key of ['profiles', 'activeProfile', 'routerHistory', 'lastSeenPromptDefaultsSnapshot',
        'mainSyspromptBackupEnabled', 'stashedMainSysprompt', 'syspromptStashArmed', 'mainSyspromptBackupTs']) {
        delete global[key];
    }
    global.gameCartridges = sparseCartridges(global.gameCartridges);
    for (const key of CAMPAIGN_STATE_KEYS) {
        if (Object.hasOwn(global, key)) campaign[key] = clone(global[key]);
        delete global[key];
    }
    for (const key of LORE_SCOPE_STATE_KEYS) delete global[key];
    const defaults = buildDefaultSettings();
    const sparseGlobal = sparseDiff(global, defaults) || {};
    sparseGlobal.factoryVersion = FACTORY_SETTINGS_VERSION;
    const releaseMetadataKeys = new Set([
        'factoryVersion', 'lastResetVersion', 'lastSeenPromptDefaultsFingerprint', 'promptDefaultsRelease',
    ]);
    sparseGlobal.customizedPaths = Object.entries(sparseGlobal)
        .filter(([key]) => !releaseMetadataKeys.has(key))
        .flatMap(([key, value]) => collectCustomizedPaths(value, key))
        .sort();
    const campaignDefaults = Object.fromEntries(CAMPAIGN_STATE_KEYS
        .filter(key => Object.hasOwn(defaults, key))
        .map(key => [key, defaults[key]]));
    return { global: sparseGlobal, campaign: sparseDiff(campaign, campaignDefaults) || {} };
}

function applyLoreScope(runtime, scopeState) {
    const defaults = buildDefaultSettings();
    const value = scopeState?.value || {};
    for (const key of LORE_SCOPE_STATE_KEYS) {
        runtime[key] = clone(Object.hasOwn(value, key) ? value[key] : defaults[key]);
    }
    Object.defineProperty(runtime, '__lorebookScopeRevision', {
        value: Number(scopeState?.revision || 0), writable: true, configurable: true, enumerable: false,
    });
}

async function loadLoreScope(runtime) {
    const scopeId = String(runtime.lorebookScopeId || '').trim();
    if (!scopeId) {
        applyLoreScope(runtime, { value: {}, revision: 0 });
        return;
    }
    const response = await appStateClient.post('/api/worldinfo/history/list', { scopeId });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Lorebook scope load failed.');
    applyLoreScope(runtime, result.scopeState || { value: {}, revision: 0 });
}

export function applyCampaignState(runtime, campaign) {
    const defaults = buildDefaultSettings();
    for (const key of CAMPAIGN_STATE_KEYS) {
        runtime[key] = clone(campaign && typeof campaign === 'object' && Object.hasOwn(campaign, key)
            ? campaign[key]
            : defaults[key]);
        if (runtime[key] === undefined) delete runtime[key];
    }
}

async function storeManagedImage(dataUrl) {
    if (!String(dataUrl || '').startsWith('data:image/')) return dataUrl;
    if (managedMedia.has(dataUrl)) return managedMedia.get(dataUrl);
    const response = await appStateClient.post('/api/app-state/multihog/media/store', { dataUrl });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not store the map background image.');
    managedMedia.set(dataUrl, result.reference);
    return result.reference;
}

async function externalizeMapThemeImages(settings) {
    const targets = [];
    if (settings.mapTheme && typeof settings.mapTheme === 'object') targets.push(settings.mapTheme);
    for (const theme of Object.values(settings.savedMapThemePresets || {})) {
        if (theme && typeof theme === 'object') targets.push(theme);
    }
    for (const theme of targets) {
        const original = theme.backgroundImage;
        if (!String(original || '').startsWith('data:image/')) continue;
        const reference = await storeManagedImage(original);
        theme.backgroundImage = reference;
        const live = settingsRoot?.[moduleName];
        if (live?.mapTheme?.backgroundImage === original) live.mapTheme.backgroundImage = reference;
        for (const saved of Object.values(live?.savedMapThemePresets || {})) {
            if (saved?.backgroundImage === original) saved.backgroundImage = reference;
        }
    }
}

async function postDocument(url, value, expectedRevision, extra = {}) {
    appStateClient.beginWrite();
    try {
        const response = await appStateClient.post(url, {
            ...extra, value, expectedRevision, mutationId: crypto.randomUUID(),
        });
        const result = await response.json().catch(() => ({}));
        if (response.status === 409) {
            const error = new Error('Multihog state changed in another tab. Reload before making more changes.');
            error.code = 'REVISION_CONFLICT';
            throw error;
        }
        if (!response.ok) throw new Error(result.error || `Multihog save failed with HTTP ${response.status}.`);
        appStateClient.finishWrite();
        return result;
    } catch (error) {
        appStateClient.failWrite(error);
        failed = error;
        statusListener({ unsafe: true, error: error.message });
        throw error;
    }
}

function enqueueGlobal(value, serialized) {
    globalQueue = globalQueue.then(async () => {
        if (serialized === globalSerialized) return;
        const result = await postDocument('/api/app-state/multihog/global/save', value, globalRevision);
        globalRevision = Number(result.revision);
        globalSerialized = serialized;
    });
    return globalQueue;
}

function enqueueCampaign(chatId, value, serialized) {
    campaignQueue = campaignQueue.then(async () => {
        if (!chatId || serialized === campaignSerialized) return;
        const result = await postDocument('/api/app-state/multihog/campaign/save', value, campaignRevision, { chatId });
        campaignRevision = Number(result.revision);
        campaignSerialized = serialized;
    });
    return campaignQueue;
}

async function persistSnapshot(settings) {
    await externalizeMapThemeImages(settings);
    const { global, campaign } = splitRuntimeState(settings);
    const saves = [enqueueGlobal(global, JSON.stringify(global))];
    if (activeCampaignId) saves.push(enqueueCampaign(activeCampaignId, campaign, JSON.stringify(campaign)));
    await Promise.all(saves);
    failed = null;
    statusListener({ unsafe: false });
}

function ensureSaveDrain() {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
        while (pendingSnapshot) {
            const snapshot = pendingSnapshot;
            pendingSnapshot = null;
            try {
                await persistSnapshot(snapshot);
            } catch (error) {
                // Preserve the newest unsaved state in memory. A later snapshot may
                // already supersede this one, in which case it remains authoritative.
                if (!pendingSnapshot) pendingSnapshot = snapshot;
                throw error;
            }
        }
        dirty = false;
    })().finally(() => {
        drainPromise = null;
    });
    return drainPromise;
}

async function cleanupRetiredBrowserAuthorities() {
    try {
        await new Promise(resolve => {
            const request = indexedDB.deleteDatabase('multihog-durable-persistence');
            request.onsuccess = request.onerror = request.onblocked = () => resolve();
        });
    } catch { /* unavailable in test/embedded contexts */ }
    try {
        for (const key of RETIRED_LOCAL_KEYS) localStorage.removeItem(key);
    } catch { /* unavailable in private/restricted contexts */ }
}

export async function initializeSqliteStateStore(options) {
    settingsRoot = options.settingsRoot;
    moduleName = options.moduleName;
    statusListener = options.onStatus || (() => {});
    const requestedChatId = String(options.chatId || '');
    const response = await appStateClient.post('/api/app-state/multihog/bootstrap', { chatId: requestedChatId });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.global) throw new Error(data.error || 'Multihog database bootstrap failed.');

    const runtime = applyTopLevelOverrides(buildDefaultSettings(), data.global.value || {});
    delete runtime.chatStates;
    delete runtime.chatStateProjectionOwner;
    applyCampaignState(runtime, data.campaign?.value);
    if (!runtime.lorebookScopeId) runtime.lorebookScopeId = crypto.randomUUID();
    await loadLoreScope(runtime);
    settingsRoot[moduleName] = runtime;
    activeCampaignId = requestedChatId;
    globalRevision = Number(data.global.revision);
    campaignRevision = Number(data.campaign?.revision || 0);
    globalSerialized = JSON.stringify(data.global.value || {});
    campaignSerialized = JSON.stringify(data.campaign?.value || {});
    removeStartupReadyListener?.();
    removeStartupReadyListener = appStateClient.onStartupReady(() => {
        if (!pendingSnapshot) return;
        return ensureSaveDrain();
    });
    appStateClient.markMultihogLoaded();
    await cleanupRetiredBrowserAuthorities();
    statusListener({ unsafe: false });
    return { source: 'sqlite', revision: globalRevision, campaignCount: data.campaignCount, needsCheckpoint: false };
}

export function markStateDirty() { dirty = true; }
export function markMemoDirty() { dirty = true; }
export function getStateStoreStatus() {
    return { unsafe: Boolean(failed), dirty, pending: Boolean(drainPromise), error: failed?.message || null };
}

export function saveStateDocuments(settings) {
    dirty = true;
    pendingSnapshot = clone(settings);
    // Extension startup can legitimately mutate defaults before native settings
    // has finished loading. Keep only the newest snapshot and let the shared
    // readiness notification start the drain; awaiting readiness here would
    // deadlock the extension loader that ultimately marks native settings ready.
    if (!appStateClient.startupReady) return Promise.resolve();
    return ensureSaveDrain();
}

export async function flushStateSaves() {
    if (drainPromise) await drainPromise;
    if (pendingSnapshot) await ensureSaveDrain();
    if (dirty && settingsRoot?.[moduleName]) await saveStateDocuments(settingsRoot[moduleName]);
}

export async function ensureDatabaseCampaignLoaded(chatId) {
    const id = String(chatId || '');
    if (!id) return false;
    if (id === activeCampaignId) return true;
    const response = await appStateClient.post('/api/app-state/multihog/campaign/get', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign load failed.');
    applyCampaignState(settingsRoot[moduleName], data.document?.value || null);
    if (!settingsRoot[moduleName].lorebookScopeId) settingsRoot[moduleName].lorebookScopeId = crypto.randomUUID();
    await loadLoreScope(settingsRoot[moduleName]);
    activeCampaignId = id;
    campaignRevision = Number(data.document?.revision || 0);
    campaignSerialized = JSON.stringify(data.document?.value || {});
    return Boolean(data.document);
}

export function getActiveDatabaseCampaignId() { return activeCampaignId; }
export function isDatabaseCampaignActive(chatId) { return String(chatId || '') === activeCampaignId; }

async function lifecycle(url, body) {
    const response = await appStateClient.post(url, body);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Campaign operation failed with HTTP ${response.status}.`);
    return result;
}

export const cloneDatabaseCampaign = (sourceChatId, targetChatId, expectedRevision = campaignRevision) => lifecycle(
    '/api/app-state/multihog/campaign/clone', {
        sourceChatId,
        targetChatId,
        expectedRevision,
        mutationId: crypto.randomUUID(),
    });
export async function saveDatabaseCampaignDocument(chatId, value, expectedRevision) {
    return postDocument('/api/app-state/multihog/campaign/save', value, expectedRevision, { chatId });
}

export async function rekeyDatabaseCampaign(sourceChatId, targetChatId, expectedRevision = campaignRevision) {
    const result = await lifecycle('/api/app-state/multihog/campaign/rekey', {
        sourceChatId,
        targetChatId,
        expectedRevision,
    });
    if (activeCampaignId === String(sourceChatId)) {
        activeCampaignId = String(targetChatId);
        campaignRevision = Number(result.revision || campaignRevision);
        campaignSerialized = JSON.stringify(result.value || {});
    }
    return result;
}
export async function deleteDatabaseCampaign(chatId, expectedRevision, scopeId = '') {
    const result = await lifecycle('/api/app-state/multihog/campaign/delete', { chatId, expectedRevision });
    if (scopeId) {
        const response = await appStateClient.post('/api/worldinfo/scope/delete', { scopeId });
        const detail = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(detail.error || 'Campaign deleted, but its lore scope cleanup failed.');
        result.loreScopeDeleted = detail.deleted === true;
    }
    return result;
}

export async function deleteDatabaseCampaignById(chatId) {
    const id = String(chatId || '').replace(/\.jsonl$/i, '');
    if (!id) return { deleted: false };
    const response = await appStateClient.post('/api/app-state/multihog/campaign/get', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign lookup before deletion failed.');
    if (!data.document) return { deleted: false };
    return deleteDatabaseCampaign(id, Number(data.document.revision), data.document.value?.lorebookScopeId || '');
}

export function installDatabaseChatChangeGuard(saveCurrent) {
    appStateClient.registerChatChangeGuard({
        before: async destinationId => {
            const currentId = activeCampaignId;
            if (currentId && currentId !== destinationId) {
                await Promise.resolve(saveCurrent(true));
                await flushStateSaves();
            }
            if (destinationId) await ensureDatabaseCampaignLoaded(destinationId);
        },
        after: async () => {},
    });
}

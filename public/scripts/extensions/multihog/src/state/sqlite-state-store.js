import { appStateClient } from '../../../../app-state-client.js';
import { buildDefaultSettings, FACTORY_SETTINGS_VERSION } from './defaults.js';
import { getFactoryCartridgePayload } from './factory-and-diff.js';
import {
    CAMPAIGN_STATE_KEYS as FIRST_PARTY_CAMPAIGN_STATE_KEYS,
    LORE_SCOPE_STATE_KEYS as FIRST_PARTY_LORE_SCOPE_STATE_KEYS,
    mergeCampaignComponents,
    MULTIHOG_COMPONENTS,
    splitCampaignComponents,
} from '../../../../multihog/schema-registry.js';

/** Fields owned by the active campaign document. */
export const CAMPAIGN_STATE_KEYS = FIRST_PARTY_CAMPAIGN_STATE_KEYS;

/** Fields whose sole persistent authority is lorebooks.sqlite3 scope_state. */
export const LORE_SCOPE_STATE_KEYS = FIRST_PARTY_LORE_SCOPE_STATE_KEYS;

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
let globalValue = {};
let campaignValues = {};
const campaignRevisions = new Map();
let globalQueue = Promise.resolve();
const campaignQueues = new Map();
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

async function postOperations(url, operations, expectedRevision, extra = {}) {
    appStateClient.beginWrite();
    try {
        const response = await appStateClient.post(url, {
            ...extra, operations, expectedRevision, mutationId: crypto.randomUUID(),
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

function topLevelOperations(previous, next) {
    const operations = [];
    for (const key of new Set([...Object.keys(previous || {}), ...Object.keys(next || {})])) {
        if (!Object.hasOwn(next || {}, key)) {
            operations.push({ type: 'delete', path: key });
        } else if (JSON.stringify(previous?.[key]) !== JSON.stringify(next[key])) {
            operations.push({ type: 'set', path: key, value: clone(next[key]) });
        }
    }
    return operations;
}

function enqueueGlobal(value) {
    globalQueue = globalQueue.then(async () => {
        const operations = topLevelOperations(globalValue, value);
        if (!operations.length) return;
        const result = await postOperations('/api/multihog/global/commit', operations, globalRevision);
        globalRevision = Number(result.revision);
        globalValue = clone(result.value || value);
    });
    return globalQueue;
}

function enqueueCampaignComponent(chatId, component, value) {
    const prior = campaignQueues.get(component) || Promise.resolve();
    const queued = prior.then(async () => {
        if (!chatId) return;
        const operations = topLevelOperations(campaignValues[component] || {}, value);
        if (!operations.length) return;
        const result = await postOperations('/api/multihog/campaign/commit', operations,
            Number(campaignRevisions.get(component) || 0), { chatId, component });
        campaignRevisions.set(component, Number(result.revision));
        campaignValues[component] = clone(result.value || value);
    });
    campaignQueues.set(component, queued);
    return queued;
}

async function persistSnapshot(settings) {
    await externalizeMapThemeImages(settings);
    const { global, campaign } = splitRuntimeState(settings);
    const saves = [enqueueGlobal(global)];
    if (activeCampaignId) {
        for (const [component, value] of Object.entries(splitCampaignComponents(campaign))) {
            saves.push(enqueueCampaignComponent(activeCampaignId, component, value));
        }
    }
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
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: requestedChatId });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.global) throw new Error(data.error || 'Multihog database bootstrap failed.');

    const runtime = applyTopLevelOverrides(buildDefaultSettings(), data.global.value || {});
    delete runtime.chatStates;
    delete runtime.chatStateProjectionOwner;
    applyCampaignState(runtime, { ...mergeCampaignComponents(data.campaign), ...(data.history || {}) });
    if (!runtime.lorebookScopeId) runtime.lorebookScopeId = crypto.randomUUID();
    await loadLoreScope(runtime);
    settingsRoot[moduleName] = runtime;
    activeCampaignId = requestedChatId;
    globalRevision = Number(data.global.revision);
    globalValue = clone(data.global.value || {});
    campaignValues = Object.fromEntries(Object.entries(data.campaign || {})
        .map(([component, document]) => [component, clone(document?.value || {})]));
    campaignRevisions.clear();
    for (const [component, document] of Object.entries(data.campaign || {})) {
        campaignRevisions.set(component, Number(document?.revision || 0));
    }
    removeStartupReadyListener?.();
    removeStartupReadyListener = appStateClient.onStartupReady(() => {
        if (!pendingSnapshot) return;
        return ensureSaveDrain();
    });
    appStateClient.markMultihogLoaded();
    await cleanupRetiredBrowserAuthorities();
    statusListener({ unsafe: false });
    return { source: 'sqlite', revision: globalRevision, campaignCount: data.summary?.campaignCount || 0, needsCheckpoint: false };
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
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign load failed.');
    applyCampaignState(settingsRoot[moduleName], { ...mergeCampaignComponents(data.campaign), ...(data.history || {}) });
    if (!settingsRoot[moduleName].lorebookScopeId) settingsRoot[moduleName].lorebookScopeId = crypto.randomUUID();
    await loadLoreScope(settingsRoot[moduleName]);
    activeCampaignId = id;
    campaignValues = Object.fromEntries(Object.entries(data.campaign || {})
        .map(([component, document]) => [component, clone(document?.value || {})]));
    campaignRevisions.clear();
    for (const [component, document] of Object.entries(data.campaign || {})) {
        campaignRevisions.set(component, Number(document?.revision || 0));
    }
    return Object.values(data.campaign || {}).some(document => Number(document?.revision || 0) > 0);
}

export function getActiveDatabaseCampaignId() { return activeCampaignId; }
export function isDatabaseCampaignActive(chatId) { return String(chatId || '') === activeCampaignId; }

async function lifecycle(url, body) {
    const response = await appStateClient.post(url, body);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Campaign operation failed with HTTP ${response.status}.`);
    return result;
}

function currentCampaignRevision() {
    return Math.max(0, ...campaignRevisions.values());
}

export const cloneDatabaseCampaign = (sourceChatId, targetChatId, expectedRevision = currentCampaignRevision()) => lifecycle(
    '/api/app-state/multihog/campaign/clone', {
        sourceChatId,
        targetChatId,
        expectedRevision,
        mutationId: crypto.randomUUID(),
    });
export async function saveDatabaseCampaignDocument(chatId, value, expectedRevision) {
    const components = splitCampaignComponents(value);
    const results = [];
    for (const [component, componentValue] of Object.entries(components)) {
        const revision = Number.isInteger(expectedRevision) ? expectedRevision : Number(campaignRevisions.get(component) || 0);
        const operations = topLevelOperations(campaignValues[component] || {}, componentValue);
        if (operations.length) results.push(await postOperations('/api/multihog/campaign/commit', operations, revision, { chatId, component }));
    }
    return { components: results };
}

export async function rekeyDatabaseCampaign(sourceChatId, targetChatId, expectedRevision = currentCampaignRevision()) {
    const result = await lifecycle('/api/app-state/multihog/campaign/rekey', {
        sourceChatId,
        targetChatId,
        expectedRevision,
    });
    if (activeCampaignId === String(sourceChatId)) {
        activeCampaignId = String(targetChatId);
        campaignRevisions.clear();
        campaignValues = {};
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
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign lookup before deletion failed.');
    const campaign = mergeCampaignComponents(data.campaign);
    const revisions = Object.values(data.campaign || {}).map(document => Number(document?.revision || 0));
    if (!revisions.some(Boolean)) return { deleted: false };
    return deleteDatabaseCampaign(id, Math.max(...revisions), campaign.lorebookScopeId || '');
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

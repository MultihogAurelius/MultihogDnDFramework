import { appStateClient } from '../../../../app-state-client.js';
import { buildDefaultSettings, FACTORY_SETTINGS_VERSION } from './defaults.js';
import { DEFAULT_MODULES } from './default-modules.js';
import { notifyManagedMainChanged } from '../../../../multihog/main-prompt-slot.js';
import { createTrackerHistorySnapshot } from '../../../../multihog/tracker-history-view.js';
import { validCyoaAcknowledgement } from '../../../../multihog/cyoa-configuration-contract.js';
import { validMapThemeAcknowledgement } from '../../../../multihog/map-theme-contract.js';
import { stripRetiredConnections, assertGenericConfigurationFields } from '../../../../multihog/configuration-policy.js';
import { hydrateRuntimeView } from './state-hydration.js';
import { getFactoryCartridgePayload } from './factory-and-diff.js';
import { CYOA_VISUAL_CONFIG_KEYS } from './chat-setup.js';
import {
    BROWSER_UI_STATE_KEYS as FIRST_PARTY_BROWSER_UI_STATE_KEYS,
    CAMPAIGN_STATE_KEYS as FIRST_PARTY_CAMPAIGN_STATE_KEYS,
    campaignComponentForKey,
    componentKeys,
    LORE_SCOPE_STATE_KEYS as FIRST_PARTY_LORE_SCOPE_STATE_KEYS,
    mergeCampaignComponents,
    MULTIHOG_COMPONENTS,
    NORMALIZED_HISTORY_STATE_KEYS,
    stateAuthorityForKey,
} from '../../../../multihog/schema-registry.js';

/** Fields owned by the active campaign document. */
export const CAMPAIGN_STATE_KEYS = FIRST_PARTY_CAMPAIGN_STATE_KEYS;

/** Fields whose sole persistent authority is lorebooks.sqlite3 scope_state. */
export const LORE_SCOPE_STATE_KEYS = FIRST_PARTY_LORE_SCOPE_STATE_KEYS;

/** Fields which are deliberately browser-local and must never enter SQLite. */
export const BROWSER_UI_STATE_KEYS = FIRST_PARTY_BROWSER_UI_STATE_KEYS;

const RETIRED_LOCAL_KEYS = Object.freeze([
    'rpg_tracker_memo_recovery_v1', 'rpg_tracker_recovery_browser_id_v1',
    'rpg_tracker_module_schema_backup', 'rpg_tracker_deleted_custom_tags',
    'rpg_tracker_critical_settings_backup', 'rpg_tracker_main_sysprompt_backup',
    'rpg_tracker_realtime_visualization_disabled', 'rpg_tracker_companion_by_chat_v1',
]);

let runtimeSettings = hydrateRuntimeView({});
let activeCampaignId = '';
let globalRevision = 0;
let globalValue = {};
let componentReadsReady = false;
let componentReadDefaults;
let campaignValues = {};
const campaignRevisions = new Map();
let globalQueue = Promise.resolve();
const campaignQueues = new Map();
const controllerSaveDrains = new Set();
const pendingDraftFields = new Map();
let draftTimer = null;
let draftDrainPromise = null;
const pendingOwnedFields = new Map();
let ownedFieldTimer = null;
let ownedFieldDrainPromise = null;
let ownedFieldGeneration = null;
let dirty = false;
let failed = null;
let failedWrite = null;
let revisionConflict = null;
let bootstrapEventCursor = 0;
let trackerHistoryView = null;
let trackerHistoryRecords = null;
let campaignLoadEpoch = 0;
let statusListener = () => {};
const managedMedia = new Map();

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function refreshDirtyFlag() {
    dirty = Boolean(
        pendingDraftFields.size || pendingOwnedFields.size || controllerSaveDrains.size
        || draftTimer || ownedFieldTimer,
    );
}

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

const RELEASE_METADATA_KEYS = new Set([
    'factoryVersion', 'lastResetVersion', 'lastSeenPromptDefaultsFingerprint', 'promptDefaultsRelease',
]);

function customizedPathsForGlobal(value) {
    return Object.entries(value)
        .filter(([key]) => !RELEASE_METADATA_KEYS.has(key) && key !== 'customizedPaths')
        .flatMap(([key, item]) => collectCustomizedPaths(item, key))
        .sort();
}

function sparseCartridges(cartridges) {
    const factory = getFactoryCartridgePayload();
    return (Array.isArray(cartridges) ? cartridges : []).slice(0, 32).map(cartridge => ({
        ...clone(cartridge),
        payload: sparseDiff(stripRetiredConnections(cartridge?.payload || {}), factory) || {},
    }));
}

function cyoaVisualOverrides(config, defaults) {
    const overrides = {};
    for (const key of CYOA_VISUAL_CONFIG_KEYS) {
        const value = Object.hasOwn(config || {}, key) ? config[key] : defaults?.[key];
        if (JSON.stringify(value) !== JSON.stringify(defaults?.[key])) {
            overrides[key] = clone(value);
        }
    }
    return overrides;
}

function campaignCyoaConfig(config) {
    const value = clone(config || {});
    for (const key of CYOA_VISUAL_CONFIG_KEYS) delete value[key];
    return value;
}

export function splitRuntimeState(settings) {
    const global = stripRetiredConnections(clone(settings || {}));
    const campaign = {};
    const defaults = buildDefaultSettings();
    global.cyoaVisualConfig = cyoaVisualOverrides(global.cyoaConfig, defaults.cyoaConfig);
    for (const key of ['chatStates', 'chatStateProjectionOwner', '_persistence', 'memoPersistedAt', 'memoPersistedBy']) {
        delete global[key];
    }
    for (const key of ['profiles', 'activeProfile', 'routerHistory', 'lastSeenPromptDefaultsSnapshot',
        'mainSyspromptBackupEnabled', 'stashedMainSysprompt', 'syspromptStashArmed', 'mainSyspromptBackupTs',
        'pollinationsApiKey']) {
        delete global[key];
    }
    global.gameCartridges = sparseCartridges(global.gameCartridges);
    for (const key of CAMPAIGN_STATE_KEYS) {
        if (Object.hasOwn(global, key)) campaign[key] = key === 'cyoaConfig'
            ? campaignCyoaConfig(global[key]) : clone(global[key]);
        delete global[key];
    }
    for (const key of LORE_SCOPE_STATE_KEYS) delete global[key];
    for (const key of BROWSER_UI_STATE_KEYS) delete global[key];
    const sparseGlobal = sparseDiff(global, defaults) || {};
    sparseGlobal.factoryVersion = FACTORY_SETTINGS_VERSION;
    sparseGlobal.customizedPaths = customizedPathsForGlobal(sparseGlobal);
    const campaignDefaults = Object.fromEntries(CAMPAIGN_STATE_KEYS
        .filter(key => Object.hasOwn(defaults, key))
        .map(key => [key, key === 'cyoaConfig' ? campaignCyoaConfig(defaults[key]) : defaults[key]]));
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

async function fetchLoreScope(runtime) {
    const scopeId = String(runtime.lorebookScopeId || '').trim();
    if (!scopeId) return { value: {}, revision: 0 };
    const response = await appStateClient.post('/api/worldinfo/scope/get', { scopeId });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Lorebook scope load failed.');
    const scope = result.scopeState;
    if (result.scopeId !== scopeId || !scope || !Number.isSafeInteger(scope.revision) || scope.revision < 0
        || !scope.value || typeof scope.value !== 'object' || Array.isArray(scope.value)) {
        throw Object.assign(new Error('The lore scope response is incomplete or belongs to another campaign. Reload before writing.'),
            { code: 'INVALID_SCOPE_ACK' });
    }
    return scope;
}

async function loadLoreScope(runtime) {
    applyLoreScope(runtime, await fetchLoreScope(runtime));
}

export function applyCampaignState(runtime, campaign, globalVisuals = null) {
    for (const key of [...NORMALIZED_HISTORY_STATE_KEYS, 'historyIndex']) delete runtime[key];
    const defaults = buildDefaultSettings();
    const visuals = {};
    const visualSource = globalVisuals == null
        ? runtime.cyoaConfig
        : { ...defaults.cyoaConfig, ...globalVisuals };
    for (const key of CYOA_VISUAL_CONFIG_KEYS) {
        visuals[key] = clone(Object.hasOwn(visualSource || {}, key)
            ? visualSource[key] : defaults.cyoaConfig[key]);
    }
    for (const key of CAMPAIGN_STATE_KEYS) {
        runtime[key] = clone(campaign && typeof campaign === 'object' && Object.hasOwn(campaign, key)
            ? campaign[key]
            : defaults[key]);
        if (runtime[key] === undefined) delete runtime[key];
    }
    runtime.cyoaConfig = { ...campaignCyoaConfig(runtime.cyoaConfig), ...visuals };
}

async function storeManagedImage(dataUrl) {
    if (!String(dataUrl || '').startsWith('data:image/')) return dataUrl;
    if (managedMedia.has(dataUrl)) return managedMedia.get(dataUrl);
    const response = await appStateClient.post('/api/multihog/media/store', { dataUrl, mutationId: crypto.randomUUID() });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not store the map background image.');
    managedMedia.set(dataUrl, result.reference);
    return result.reference;
}

const PANEL_BACKGROUND_FIELDS = Object.freeze([
    'panelBgImage', 'panelBgImageNight', 'agentPanelBgImage', 'agentPanelBgImageNight',
]);

async function externalizePanelBackgroundImages(settings) {
    for (const key of PANEL_BACKGROUND_FIELDS) {
        const original = settings[key];
        if (!String(original || '').startsWith('data:image/')) continue;
        const reference = await storeManagedImage(original);
        settings[key] = reference;
        if (runtimeSettings[key] === original) runtimeSettings[key] = reference;
    }
}

async function postOperations(url, operations, expectedRevision, extra = {}, mutationId = crypto.randomUUID()) {
    return postStateWrite(url, { ...extra, operations, expectedRevision, mutationId });
}

async function postStateWrite(url, body) {
    if (revisionConflict) throw revisionConflict;
    appStateClient.beginWrite({ mutationId: body.mutationId });
    try {
        const response = await appStateClient.post(url, body);
        const result = await response.json().catch(() => ({}));
        if (response.status === 409) {
            const error = new Error('Multihog state changed in another tab. Reload before making more changes.');
            error.code = 'REVISION_CONFLICT';
            revisionConflict = error;
            throw error;
        }
        if (!response.ok) throw Object.assign(new Error(result.error || `Multihog save failed with HTTP ${response.status}.`), { status: response.status });
        appStateClient.finishWrite({ mutationId: body.mutationId });
        if (typeof body.mutationId === 'string' && failedWrite?.mutationId === body.mutationId && failed === failedWrite.error) {
            failed = null;
            failedWrite = null;
            statusListener({ unsafe: false });
        }
        return result;
    } catch (error) {
        const retryable = error.code !== 'REVISION_CONFLICT' && (!Number.isInteger(error.status) || error.status >= 500);
        appStateClient.failWrite(error, { mutationId: retryable ? body.mutationId : undefined });
        failed = error;
        failedWrite = { mutationId: body.mutationId, error };
        statusListener({ unsafe: true, error: error.message });
        throw error;
    }
}

function enqueueGlobalFieldOperations(snapshot, expectedRevision, mutationId) {
    if (Object.hasOwn(snapshot, 'npcLibrary')) throw new TypeError('NPC library writes require immutable record intents.');
    globalQueue = globalQueue.catch(() => {}).then(async () => {
        if (expectedRevision !== undefined && expectedRevision !== globalRevision) {
            throw Object.assign(new Error('Global configuration changed. Reopen the editor before saving.'), { code: 'REVISION_CONFLICT' });
        }
        const nextGlobal = clone(globalValue);
        for (const [key, field] of Object.entries(snapshot)) {
            if (field.present) nextGlobal[key] = clone(field.value);
            else delete nextGlobal[key];
        }
        nextGlobal.factoryVersion = FACTORY_SETTINGS_VERSION;
        nextGlobal.customizedPaths = customizedPathsForGlobal(nextGlobal);
        const operations = [];
        const pending = {
            ...snapshot,
            factoryVersion: { present: true, value: nextGlobal.factoryVersion },
            customizedPaths: { present: true, value: nextGlobal.customizedPaths },
        };
        for (const [key, field] of Object.entries(pending)) {
            if (!field.present) {
                if (Object.hasOwn(globalValue, key)) operations.push({ type: 'delete', path: key });
            } else if (JSON.stringify(globalValue[key]) !== JSON.stringify(field.value)) {
                operations.push({ type: 'set', path: key, value: clone(field.value) });
            }
        }
        if (!operations.length) return;
        const result = await postOperations('/api/multihog/global/commit', operations, globalRevision, {}, mutationId);
        globalRevision = Number(result.revision);
        globalValue = clone(result.value || globalValue);
        notifyManagedMainChanged();
    });
    return globalQueue;
}

function enqueueCampaignFieldOperations(chatId, component, snapshot, expectedRevision, mutationId) {
    const queueKey = `${chatId}\u0000${component}`;
    const prior = campaignQueues.get(queueKey) || Promise.resolve();
    const queued = prior.catch(() => {}).then(async () => {
        if (!chatId) return;
        if (chatId !== activeCampaignId) throw Object.assign(new Error('The campaign changed before its queued write.'), { code: 'CAMPAIGN_NOT_LOADED' });
        if (expectedRevision !== undefined && expectedRevision !== Number(campaignRevisions.get(component) || 0)) {
            throw Object.assign(new Error('Campaign configuration changed. Reopen the editor before saving.'), { code: 'REVISION_CONFLICT' });
        }
        const stored = campaignValues[component] || {};
        const operations = [];
        for (const [key, field] of Object.entries(snapshot)) {
            if (!field.present) {
                if (Object.hasOwn(stored, key)) operations.push({ type: 'delete', path: key });
            } else if (JSON.stringify(stored[key]) !== JSON.stringify(field.value)) {
                operations.push({ type: 'set', path: key, value: clone(field.value) });
            }
        }
        if (!operations.length) return;
        const result = await postOperations('/api/multihog/campaign/commit', operations,
            Number(campaignRevisions.get(component) || 0), { chatId, component }, mutationId);
        if (activeCampaignId === chatId) {
            campaignRevisions.set(component, Number(result.revision));
            campaignValues[component] = clone(result.value || stored);
            notifyManagedMainChanged();
        }
    });
    campaignQueues.set(queueKey, queued);
    return queued;
}


function ensureDraftDrain() {
    if (draftDrainPromise) return draftDrainPromise;
    draftDrainPromise = (async () => {
        while (pendingDraftFields.size) {
            const batch = [...pendingDraftFields.entries()];
            pendingDraftFields.clear();
            const chatId = batch[0][1].chatId;
            try {
                if (chatId !== activeCampaignId || batch.some(([, field]) => field.chatId !== chatId)) {
                    throw new Error('The direct-prompt campaign changed before its save completed. Reload before editing.');
                }
                const defaults = buildDefaultSettings();
                const snapshot = Object.fromEntries(batch.map(([key, field]) => [key,
                    field.value === defaults[key]
                        ? { present: false }
                        : { present: true, value: field.value },
                ]));
                await enqueueCampaignFieldOperations(chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, snapshot);
                if (chatId === activeCampaignId) {
                    const acknowledged = campaignValues[MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG] || {};
                    for (const [key] of batch) runtimeSettings[key] = clone(acknowledged[key] ?? defaults[key]);
                }
            } catch (error) {
                for (const [key, field] of batch) {
                    if (!pendingDraftFields.has(key)) pendingDraftFields.set(key, field);
                }
                failed = error;
                statusListener({ unsafe: true, error: error.message });
                throw error;
            }
        }
        refreshDirtyFlag();
    })().finally(() => { draftDrainPromise = null; });
    return draftDrainPromise;
}

async function cleanupRetiredBrowserAuthorities() {
    try {
        await Promise.all(['multihog-durable-persistence', 'SillyTavern_Prompts'].map(name => new Promise(resolve => {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = request.onerror = request.onblocked = () => resolve();
        })));
    } catch { /* unavailable in test/embedded contexts */ }
    try {
        for (const key of RETIRED_LOCAL_KEYS) localStorage.removeItem(key);
    } catch { /* unavailable in private/restricted contexts */ }
    try {
        const retired = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key?.startsWith('rpg_rt_last_loc_')) retired.push(key);
        }
        for (const key of retired) sessionStorage.removeItem(key);
    } catch { /* unavailable in private/restricted contexts */ }
}

export async function initializeSqliteStateStore(options) {
    trackerHistoryView = null;
    statusListener = options.onStatus || (() => {});
    const requestedChatId = String(options.chatId || '');
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: requestedChatId });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.global) throw new Error(data.error || 'Multihog database bootstrap failed.');

    if (revisionConflict) {
        // Explicit re-bootstrap after a conflict is a reload, not a rebase.
        clearTimeout(draftTimer);
        clearTimeout(ownedFieldTimer);
        draftTimer = ownedFieldTimer = null;
        pendingOwnedFields.clear();
        pendingDraftFields.clear();
        campaignQueues.clear();
        globalQueue = Promise.resolve();
        dirty = false;
    }

    const runtime = applyTopLevelOverrides(buildDefaultSettings(), data.global.value || {});
    delete runtime.chatStates;
    delete runtime.chatStateProjectionOwner;
    const history = createTrackerHistorySnapshot(data.history, { chatId: requestedChatId,
        revision: Number(data.campaign?.tracker?.revision || 0), epoch: campaignLoadEpoch });
    applyCampaignState(runtime, mergeCampaignComponents(data.campaign),
        data.global.value?.cyoaVisualConfig);
    hydrateRuntimeView(runtime);
    if (!runtime.lorebookScopeId) runtime.lorebookScopeId = requestedChatId;
    await loadLoreScope(runtime);
    runtimeSettings = runtime;
    revisionConflict = null;
    failed = null;
    failedWrite = null;
    bootstrapEventCursor = Number(data.eventCursor || 0);
    activeCampaignId = requestedChatId;
    trackerHistoryRecords = history;
    globalRevision = Number(data.global.revision);
    globalValue = clone(data.global.value || {});
    campaignValues = Object.fromEntries(Object.entries(data.campaign || {})
        .map(([component, document]) => [component, clone(document?.value || {})]));
    campaignRevisions.clear();
    for (const [component, document] of Object.entries(data.campaign || {})) {
        campaignRevisions.set(component, Number(document?.revision || 0));
    }
    appStateClient.markMultihogLoaded();
    componentReadsReady = true;
    notifyManagedMainChanged();
    await cleanupRetiredBrowserAuthorities();
    statusListener({ unsafe: false });
    return { source: 'sqlite', revision: globalRevision, campaignCount: data.summary?.campaignCount || 0, needsCheckpoint: false };
}


/** Debounce only a campaign-owned direct-prompt draft, never a whole settings snapshot. */
export function saveDirectPromptDraft(key, value, delay = 600, { chatId = activeCampaignId, viewSignal } = {}) {
    if (!['stateTrackerDirectPrompt', 'routerDirectPrompt', 'mapUpdaterDirectPrompt',
        'mapEvolutionDirectPrompt', 'mapArchitectDirectPrompt'].includes(key)) {
        throw new TypeError(`No direct-prompt draft field named ${key}.`);
    }
    if (viewSignal?.aborted || !chatId || chatId !== activeCampaignId) {
        throw Object.assign(new Error('The direct-prompt campaign changed. Reopen its terminal before editing.'), { code: 'CAMPAIGN_NOT_LOADED' });
    }
    dirty = true;
    pendingDraftFields.set(key, { chatId, value: String(value ?? '') });
    if (draftTimer) clearTimeout(draftTimer);
    if (delay > 0) {
        draftTimer = setTimeout(() => {
            draftTimer = null;
            void ensureDraftDrain().catch(() => {});
        }, delay);
        return Promise.resolve();
    }
    draftTimer = null;
    return ensureDraftDrain();
}

/**
 * Coalesce high-frequency edits to their owning fields. Values and the active
 * campaign are captured at schedule time. flushStateSaves drains this queue
 * before chat navigation can apply the write to a different campaign.
 */
export function saveSettingsFieldsDebounced(keys, delay = 600) {
    const requested = [...new Set(Array.isArray(keys) ? keys : [keys])]
        .map(key => String(key || '').trim())
        .filter(Boolean);
    assertGenericConfigurationFields(requested);
    const defaults = buildDefaultSettings();
    for (const key of requested) {
        if (key === 'npcLibrary') throw new TypeError('NPC library writes require immutable record intents.');
        if (['cyoaConfig', 'cyoaVisualConfig', 'gameCartridges', 'mapTheme', 'savedMapThemePresets'].includes(key)) {
            throw new TypeError(`${key} requires its dedicated immediate save path.`);
        }
        const component = campaignComponentForKey(key);
        if (!component) {
            if (BROWSER_UI_STATE_KEYS.includes(key)) throw new TypeError(`${key} is browser-local UI state.`);
            if (!Object.hasOwn(defaults, key)) throw new TypeError(`No global configuration field named ${key}.`);
            if (CAMPAIGN_STATE_KEYS.includes(key)) throw new TypeError(`${key} belongs to campaign state.`);
            if (LORE_SCOPE_STATE_KEYS.includes(key)) throw new TypeError(`${key} belongs to lore scope state.`);
        }
    }
    for (const key of requested) {
        const component = campaignComponentForKey(key);
        pendingOwnedFields.set(key, {
            chatId: component ? activeCampaignId : null,
            value: clone(runtimeSettings[key]),
        });
    }
    if (!requested.length) return Promise.resolve();
    dirty = true;
    if (!ownedFieldGeneration) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        ownedFieldGeneration = { promise, resolve, reject };
    }
    const promise = ownedFieldGeneration.promise;
    if (ownedFieldTimer) clearTimeout(ownedFieldTimer);
    const wait = Number(delay) > 0 ? Number(delay) : 0;
    if (wait > 0) {
        ownedFieldTimer = setTimeout(() => {
            ownedFieldTimer = null;
            void drainOwnedFieldsNow().catch(() => {});
        }, wait);
    } else {
        ownedFieldTimer = null;
        void drainOwnedFieldsNow().catch(() => {});
    }
    return promise;
}

function ensureOwnedFieldDrain() {
    if (ownedFieldDrainPromise) return ownedFieldDrainPromise;
    ownedFieldDrainPromise = (async () => {
        while (pendingOwnedFields.size) {
            const batch = [...pendingOwnedFields.entries()];
            pendingOwnedFields.clear();
            try {
                const mismatched = batch.filter(([, field]) => field.chatId && field.chatId !== activeCampaignId);
                const writable = batch.filter(([key]) => !mismatched.some(([other]) => other === key));
                for (const [key, field] of mismatched) {
                    if (!pendingOwnedFields.has(key)) pendingOwnedFields.set(key, field);
                }
                if (writable.length) {
                    const defaults = buildDefaultSettings();
                    const campaignSnapshots = new Map();
                    const globalSnapshot = {};
                    for (const [key, field] of writable) {
                        const component = campaignComponentForKey(key);
                        const snapshot = field.value === undefined || JSON.stringify(field.value) === JSON.stringify(defaults[key])
                            ? { present: false }
                            : { present: true, value: field.value };
                        if (component) {
                            if (!campaignSnapshots.has(component)) campaignSnapshots.set(component, {});
                            campaignSnapshots.get(component)[key] = snapshot;
                        } else {
                            globalSnapshot[key] = snapshot;
                        }
                    }
                    await Promise.all([
                        ...[...campaignSnapshots.entries()].map(([component, snapshot]) =>
                            enqueueCampaignFieldOperations(activeCampaignId, component, snapshot)),
                        ...(Object.keys(globalSnapshot).length ? [enqueueGlobalFieldOperations(globalSnapshot)] : []),
                    ]);
                    failed = null;
                    statusListener({ unsafe: false });
                }
                if (mismatched.length) {
                    throw new Error('The campaign changed before its field save completed. Reload before editing.');
                }
            } catch (error) {
                for (const [key, field] of batch) {
                    if (!pendingOwnedFields.has(key)) pendingOwnedFields.set(key, field);
                }
                failed = error;
                statusListener({ unsafe: true, error: error.message });
                throw error;
            }
        }
        refreshDirtyFlag();
    })().finally(() => { ownedFieldDrainPromise = null; });
    return ownedFieldDrainPromise;
}

async function drainOwnedFieldsNow() {
    if (ownedFieldTimer) {
        clearTimeout(ownedFieldTimer);
        ownedFieldTimer = null;
    }
    const generation = ownedFieldGeneration;
    ownedFieldGeneration = null;
    try {
        if (ownedFieldDrainPromise) await ownedFieldDrainPromise;
        if (pendingOwnedFields.size) await ensureOwnedFieldDrain();
        generation?.resolve();
    } catch (error) {
        generation?.reject(error);
        throw error;
    }
}

/**
 * Persist selected campaign fields through their owning component queues.
 * Values are captured at call time so navigation cannot redirect a late write
 * to the newly active campaign.
 */
export function saveCampaignFields(keys, { chatId = activeCampaignId } = {}) {
    if (!chatId) return Promise.resolve();
    if (chatId !== activeCampaignId) {
        const error = new Error('The campaign changed before its component write was captured. Reload before editing.');
        failed = error;
        statusListener({ unsafe: true, error: error.message });
        return Promise.reject(error);
    }
    const grouped = new Map();
    const defaults = buildDefaultSettings();
    for (const key of [...new Set(Array.isArray(keys) ? keys : [keys])]) {
        const component = campaignComponentForKey(key);
        if (!component) throw new TypeError(`No campaign component owns ${key}.`);
        if (!grouped.has(component)) grouped.set(component, {});
        const fieldValue = key === 'cyoaConfig'
            ? campaignCyoaConfig(runtimeSettings[key]) : runtimeSettings[key];
        const defaultValue = key === 'cyoaConfig'
            ? campaignCyoaConfig(defaults[key]) : defaults[key];
        const present = Object.hasOwn(runtimeSettings, key)
            && JSON.stringify(fieldValue) !== JSON.stringify(defaultValue);
        grouped.get(component)[key] = present
            ? { present: true, value: clone(fieldValue) }
            : { present: false };
    }
    if (!grouped.size) return Promise.resolve();
    dirty = true;
    const writes = [...grouped.entries()]
        .map(([component, snapshot]) => enqueueCampaignFieldOperations(chatId, component, snapshot));
    if (grouped.get(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG)?.cyoaConfig) {
        writes.push(saveGlobalFields(['cyoaVisualConfig']));
    }
    return Promise.all(writes)
        .then(() => {
            failed = null;
            refreshDirtyFlag();
            statusListener({ unsafe: false });
        });
}

/**
 * Persist selected global fields without cloning or diffing campaign state.
 * Factory-equal values are deleted from the sparse global document. The two
 * derived schema markers travel with the same atomic commit.
 */
export async function saveGlobalFields(keys) {
    const requested = [...new Set(Array.isArray(keys) ? keys : [keys])]
        .map(key => String(key || '').trim())
        .filter(Boolean);
    assertGenericConfigurationFields(requested);
    const defaults = buildDefaultSettings();
    for (const key of requested) {
        if (BROWSER_UI_STATE_KEYS.includes(key)) throw new TypeError(`${key} is browser-local UI state.`);
        if (!Object.hasOwn(defaults, key)) throw new TypeError(`No global configuration field named ${key}.`);
        if (CAMPAIGN_STATE_KEYS.includes(key)) throw new TypeError(`${key} belongs to campaign state.`);
        if (LORE_SCOPE_STATE_KEYS.includes(key)) throw new TypeError(`${key} belongs to lore scope state.`);
        if (stateAuthorityForKey(key) !== MULTIHOG_COMPONENTS.GLOBAL_CONFIG) throw new TypeError(`No global authority owns ${key}.`);
    }
    if (!requested.length) return;
    // Capture only these owned values before media work yields. A late upload must
    // neither serialize the next editor's fields nor persist a new campaign view.
    const captured = Object.fromEntries(requested.map(key => [key, clone(key === 'cyoaVisualConfig'
        ? runtimeSettings.cyoaConfig : runtimeSettings[key])]));
    await persistGlobalValues(captured, defaults);
}

/** Power and captured-chat cancellation share one server transaction and receipt. */
export function commitRuntimePower({ chatId, enabled, expectedRevision, mutationId }) {
    if (!componentReadsReady) throw Object.assign(new Error('Multihog state is not loaded.'), { code: 'STATE_NOT_READY' });
    if (typeof chatId !== 'string' || typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedRevision)
        || expectedRevision < 0 || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128) {
        throw new TypeError('An inspected runtime power intent is required.');
    }
    const request = { chatId, enabled, expectedRevision, mutationId };
    const queued = globalQueue.catch(() => {}).then(async () => {
        const result = await postStateWrite('/api/multihog/runtime/power', request);
        if (result.scope !== 'global' || result.scopeId !== 'current' || result.component !== 'global-config'
            || result.revision !== expectedRevision + 1 || result.chatId !== chatId || result.mutationId !== mutationId
            || result.enabled !== enabled || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)
            || (Object.hasOwn(result.value, 'enabled') && result.value.enabled !== enabled) || !Array.isArray(result.cancelledRunIds)
            || result.cancelledRunIds.some(id => typeof id !== 'string' || !id)) {
            const error = Object.assign(new Error('Invalid runtime power acknowledgement. Reload before editing.'), { code: 'INVALID_POWER_ACK' });
            failed = revisionConflict = error; appStateClient.blockWrites(error);
            statusListener({ unsafe: true, error: error.message }); throw error;
        }
        // A receipt may predate an already-adopted feed update. Never roll that view back.
        if (result.revision >= globalRevision) {
            globalRevision = result.revision; globalValue = clone(result.value);
            runtimeSettings.enabled = enabled;
            notifyManagedMainChanged();
        }
        return result;
    });
    globalQueue = queued;
    return queued;
}

/** Commit explicit editor values without first mutating the compatibility view. */
export async function commitGlobalValues(values, { expectedRevision, mutationId } = {}) {
    if (!componentReadsReady) throw Object.assign(new Error('Multihog state is not loaded.'), { code: 'STATE_NOT_READY' });
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TypeError('Global field values are required.');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new TypeError('An inspected global revision is required.');
    if (mutationId !== undefined && (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128)) throw new TypeError('A valid global mutation ID is required.');
    const fields = Object.keys(values);
    if (fields.includes('enabled')) throw new TypeError('Master power requires its captured runtime intent.');
    assertGenericConfigurationFields(fields);
    const view = readStateComponent(MULTIHOG_COMPONENTS.GLOBAL_CONFIG, { fields });
    if (view.revision !== expectedRevision) throw Object.assign(new Error('Global configuration changed. Reopen the editor before saving.'), { code: 'REVISION_CONFLICT' });
    const before = Object.fromEntries(fields.map(key => [key, clone(runtimeSettings[key])]));
    await persistGlobalValues(clone(values), buildDefaultSettings(), expectedRevision, mutationId);
    // The old facade is a compatibility projection only. Do not overwrite an
    // unrelated legacy editor's pending field while adopting acknowledged values.
    const acknowledged = readStateComponent(MULTIHOG_COMPONENTS.GLOBAL_CONFIG, { fields });
    for (const key of fields) {
        if (JSON.stringify(runtimeSettings[key]) === JSON.stringify(before[key])) runtimeSettings[key] = clone(acknowledged.value[key]);
    }
    return acknowledged;
}

/** Detached, revision-bound values; never capture a mutable whole settings facade. */
export async function commitCampaignValues(values, { chatId = activeCampaignId, component = MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, expectedRevision, mutationId } = {}) {
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) throw new TypeError('Campaign values are required.');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new TypeError('An inspected campaign component revision is required.');
    if (mutationId !== undefined && (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128)) throw new TypeError('A valid campaign mutation ID is required.');
    const fields = Object.keys(values);
    const view = readStateComponent(component, { chatId, fields });
    if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG) throw new TypeError('Global values require the global writer.');
    if (view.revision !== expectedRevision) throw Object.assign(new Error('Campaign configuration changed. Reopen the editor before saving.'), { code: 'REVISION_CONFLICT' });
    const defaults = buildDefaultSettings();
    const before = Object.fromEntries(fields.map(key => [key, clone(runtimeSettings[key])]));
    const snapshot = Object.fromEntries(fields.map(key => {
        const value = key === 'cyoaConfig' ? campaignCyoaConfig(values[key]) : values[key];
        const baseline = key === 'cyoaConfig' ? campaignCyoaConfig(defaults[key]) : defaults[key];
        return [key, value === undefined || JSON.stringify(value) === JSON.stringify(baseline)
            ? { present: false } : { present: true, value: clone(value) }];
    }));
    await enqueueCampaignFieldOperations(chatId, component, snapshot, expectedRevision, mutationId);
    const acknowledged = readStateComponent(component, { chatId, fields });
    for (const key of fields) {
        if (JSON.stringify(runtimeSettings[key]) === JSON.stringify(before[key])) runtimeSettings[key] = clone(acknowledged.value[key]);
    }
    return acknowledged;
}

/** NPC relationships are scoped leaf intents; only their acknowledged Tracker component is adopted. */
export function commitLibraryPlayerCardValue(request) {
    const captured = clone(request), epoch = campaignLoadEpoch;
    const { chatId, expectedTrackerRevision, expectedGlobalRevision, libraryId } = captured;
    const queueKey = `${chatId}\u0000tracker`, prior = campaignQueues.get(queueKey) || Promise.resolve();
    const queued = prior.catch(() => {}).then(async () => {
        if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch || expectedGlobalRevision !== globalRevision
            || expectedTrackerRevision !== Number(campaignRevisions.get('tracker') || 0)) {
            throw Object.assign(new Error('The inspected Player Card or library changed. Reopen the library.'), { code: 'REVISION_CONFLICT' });
        }
        const result = await postStateWrite('/api/multihog/npc-library/player-card', captured);
        const card = result.value?.playerCharacter;
        if (result.scopeId !== chatId || result.component !== 'tracker' || result.mutationId !== captured.mutationId
            || result.libraryId !== libraryId || result.globalRevision !== expectedGlobalRevision || result.revision !== expectedTrackerRevision + 1
            || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)
            || result.record?.id !== libraryId || typeof result.record.name !== 'string' || typeof result.record.content !== 'string'
            || card?.name !== result.record.name || card?.bio !== result.record.content) {
            revisionConflict = Object.assign(new Error('Player Card acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
            throw revisionConflict;
        }
        if (activeCampaignId === chatId && epoch === campaignLoadEpoch) {
            campaignValues.tracker = clone(result.value); campaignRevisions.set('tracker', result.revision);
            runtimeSettings.playerCharacter = clone(card); notifyManagedMainChanged();
        }
        return result;
    });
    campaignQueues.set(queueKey, queued); return queued;
}

export function commitNpcRelationshipValue(request) {
    const captured = clone(request), epoch = campaignLoadEpoch;
    const { chatId, trackerRevision } = captured.inspection;
    const queueKey = `${chatId}\u0000tracker`, prior = campaignQueues.get(queueKey) || Promise.resolve();
    const queued = prior.catch(() => {}).then(async () => {
        if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch || trackerRevision !== Number(campaignRevisions.get('tracker') || 0)) {
            throw Object.assign(new Error('The inspected relationship campaign changed. Reopen its card.'), { code: 'REVISION_CONFLICT' });
        }
        const result = await postStateWrite('/api/multihog/npc/relationship/commit', captured);
        const relation = result.value?.npcRelationshipValues?.[captured.inspection.entryId];
        if (result.scopeId !== chatId || result.component !== 'tracker' || result.mutationId !== captured.mutationId
            || result.entryId !== captured.inspection.entryId || result.revision !== trackerRevision + 1
            || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)
            || !Array.isArray(result.affectedIds) || result.affectedIds.length !== 1 || result.affectedIds[0] !== result.entryId
            || JSON.stringify(result.operation) !== JSON.stringify(captured.operation)
            || Object.keys(captured.inspection).some(key => result.inspection?.[key] !== (key === 'trackerRevision' ? result.revision : captured.inspection[key]))
            || (captured.operation.type === 'set' && relation?.[captured.operation.field] !== captured.operation.value)
            || (captured.operation.type === 'clear-log' && result.value?.npcRelationshipLog?.[result.entryId] !== undefined)) {
            revisionConflict = Object.assign(new Error('Relationship acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
            throw revisionConflict;
        }
        if (activeCampaignId === chatId && epoch === campaignLoadEpoch) {
            campaignValues.tracker = clone(result.value); campaignRevisions.set('tracker', result.revision);
            for (const key of ['npcRelationshipValues', 'npcRelationshipLog']) runtimeSettings[key] = clone(result.value[key] || {});
            notifyManagedMainChanged();
        }
        return result;
    });
    campaignQueues.set(queueKey, queued);
    return queued;
}

/** Library edits are record intents, never a browser replacement of the catalog. */
export function commitLoreDefinitionValue(operation, { expectedRevision, mutationId } = {}) {
    const captured = clone(operation);
    const queued = globalQueue.catch(() => {}).then(async () => {
        if (expectedRevision !== globalRevision) throw Object.assign(new Error('The inspected lore definitions changed. Reload their editor.'), { code: 'REVISION_CONFLICT' });
        const result = await postStateWrite('/api/multihog/lore/definitions/commit', { operation: captured, expectedRevision, mutationId });
        if (result.scopeId !== 'current' || result.component !== 'global-config' || result.mutationId !== mutationId
            || result.revision !== expectedRevision + 1 || JSON.stringify(result.operation) !== JSON.stringify(captured)
            || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)
            || !Array.isArray(result.affectedIds) || result.affectedIds.some(id => typeof id !== 'string')) {
            revisionConflict = Object.assign(new Error('Lore definition acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
            throw revisionConflict;
        }
        globalValue = clone(result.value); globalRevision = result.revision;
        runtimeSettings.routerModules = clone(result.value.routerModules || {});
        for (const [id, defaults] of Object.entries(DEFAULT_MODULES)) runtimeSettings.routerModules[id] = { ...clone(defaults), ...runtimeSettings.routerModules[id] };
        runtimeSettings.routerCustomTags = clone(result.value.routerCustomTags || []);
        notifyManagedMainChanged();
        return result;
    });
    globalQueue = queued;
    return queued;
}

export function commitNpcLibraryOperations(operations, { expectedRevision, mutationId = crypto.randomUUID() } = {}) {
    const captured = clone(operations);
    const queued = globalQueue.catch(() => {}).then(async () => {
        if (expectedRevision !== globalRevision) throw Object.assign(new Error('The inspected NPC library changed. Reload its editor.'), { code: 'REVISION_CONFLICT' });
        const result = await postOperations('/api/multihog/npc-library/commit', captured, expectedRevision, {}, mutationId);
        const previous = globalValue.npcLibrary || [];
        globalValue = clone(result.value);
        globalRevision = result.revision;
        if (JSON.stringify(runtimeSettings.npcLibrary || []) === JSON.stringify(previous)) runtimeSettings.npcLibrary = clone(result.value.npcLibrary);
        notifyManagedMainChanged();
        return result;
    });
    globalQueue = queued;
    return queued;
}

/** Actor intent commits inspected memo identity and then refreshes acknowledged component views. */
export async function renameMemoActorValue(request) {
    const captured = clone(request), epoch = campaignLoadEpoch;
    await flushStateSaves();
    if (captured.chatId !== activeCampaignId || epoch !== campaignLoadEpoch
        || captured.expectedTrackerRevision !== Number(campaignRevisions.get('tracker') || 0)) {
        throw Object.assign(new Error('The inspected actor changed. Reopen its editor.'), { code: 'REVISION_CONFLICT' });
    }
    const result = await postStateWrite('/api/multihog/tracker/actors/rename', captured);
    if (result.chatId !== captured.chatId || result.actorId !== captured.actorId || result.label !== captured.label
        || result.chatRevision !== captured.expectedChatRevision
        || !Number.isSafeInteger(result.componentRevisions?.tracker)
        || result.componentRevisions.tracker <= captured.expectedTrackerRevision) {
        revisionConflict = Object.assign(new Error('Actor rename acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (captured.chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, detached: true };
    try { await refreshDatabaseCampaign(captured.chatId); }
    catch (error) {
        revisionConflict = Object.assign(new Error('Actor rename was committed, but its view could not refresh. Reload before editing.'),
            { code: 'STATE_REFRESH_REQUIRED', cause: error });
        return { ...result, refreshRequired: true };
    }
    return { ...result, detached: captured.chatId !== activeCampaignId || epoch !== campaignLoadEpoch };
}

/** Subject-bound approval shares the existing serialized visual component writer. */
export async function commitVisualReferenceValue(reference, context, mutationId = crypto.randomUUID()) {
    const request = { chatId: context.chatId, expectedVisualRevision: context.expectedVisualRevision, expectedChatRevision: context.expectedChatRevision,
        target: clone(context.target), reference };
    return enqueueVisualIntent('/api/multihog/images/reference/commit', request, mutationId);
}

export async function clearVisualReferenceValues(context, fields, mutationId = crypto.randomUUID()) {
    return enqueueVisualIntent('/api/multihog/images/references/clear', {
        chatId: context.chatId, expectedChatRevision: context.expectedChatRevision,
        expectedVisualRevision: context.expectedVisualRevision, fields: clone(fields),
    }, mutationId);
}

export async function reassignVisualReferenceValue(unassignedId, context, mutationId = crypto.randomUUID()) {
    return enqueueVisualIntent('/api/multihog/images/reference/reassign', {
        chatId: context.chatId, expectedChatRevision: context.expectedChatRevision,
        expectedVisualRevision: context.expectedVisualRevision, target: clone(context.target), unassignedId,
    }, mutationId);
}

async function enqueueVisualIntent(route, request, mutationId) {
    const { chatId, expectedVisualRevision } = request;
    const component = MULTIHOG_COMPONENTS.VISUAL;
    const epoch = campaignLoadEpoch;
    const queueKey = `${chatId}\u0000${component}`;
    const prior = campaignQueues.get(queueKey) || Promise.resolve();
    const queued = prior.catch(() => {}).then(async () => {
        if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch
            || expectedVisualRevision !== Number(campaignRevisions.get(component) || 0)) {
            throw Object.assign(new Error('The image approval context changed. Reopen its editor.'), { code: 'REVISION_CONFLICT' });
        }
        const result = await postStateWrite(route, { ...request, mutationId });
        if (chatId === activeCampaignId && epoch === campaignLoadEpoch) {
            const previous = campaignValues[component] || {};
            campaignValues[component] = clone(result.value);
            campaignRevisions.set(component, result.revision);
            for (const field of ['visualReferences', 'unassignedVisualReferences', 'visualReferencesByEntryId',
                'visualReferencesByActorId', 'visualReferencesBySubjectId', 'customPortraits', 'customLocationImages']) {
                if (JSON.stringify(runtimeSettings[field] || {}) === JSON.stringify(previous[field] || {})) runtimeSettings[field] = clone(result.value[field] || {});
            }
            notifyManagedMainChanged();
        }
        return { ...result, detached: chatId !== activeCampaignId || epoch !== campaignLoadEpoch };
    });
    campaignQueues.set(queueKey, queued);
    return queued;
}

/** One acknowledged server transaction owns the reviewed catalog bundle and its campaign activation. */
export async function approveGameSystemValues(draft, { context, existingSystemId = null, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/game-systems/approve', { draft: clone(draft), existingSystemId }, context, mutationId);
}

export async function approveCustomFieldValue(field, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/custom-fields/approve', { field: clone(field) }, context, mutationId);
}

export async function commitCustomModuleValues(operations, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/custom-modules/commit', { operations: clone(operations) }, context, mutationId);
}

export async function commitNpcCardPreferenceValues(values, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/npc-card/preferences/commit', { values: clone(values), expectedTrackerRevision: context?.trackerView?.revision }, context, mutationId);
}

export async function clearCustomModuleValues(moduleIds, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/custom-modules/clear', { moduleIds: clone(moduleIds),
        expectedTrackerRevision: context?.trackerView?.revision }, context, mutationId);
}

export async function manageGameSystemValues(operation, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/game-systems/commit', { operation: clone(operation) }, context, mutationId);
}

export async function commitControlRoomValues(operations, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/control-room/commit', { operations: clone(operations) }, context, mutationId);
}
export async function commitCyoaConfigurationValue(operation, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/cyoa/commit', { operation: clone(operation) }, context, mutationId);
}
export async function commitMapThemeValue(operation, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/map-theme/commit', { operation: clone(operation) }, context, mutationId);
}
export async function commitTrackerModuleValue(operation, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/tracker/modules/commit', { operation: clone(operation),
        expectedSchedulerRevision: context?.schedulerView?.revision }, context, mutationId);
}

export async function loadCartridgeValues(cartridgeId, groups, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/cartridges/load', { cartridgeId, groups: clone(groups) }, context, mutationId);
}

export async function commitCartridgeValues(operation, { context, mutationId = crypto.randomUUID() } = {}) {
    return writeGameSystemIntent('/api/multihog/cartridges/commit', { operation: clone(operation) }, context, mutationId);
}

async function writeGameSystemIntent(route, intent, context, mutationId) {
    const chatId = context?.chat?.chatId || '', epoch = campaignLoadEpoch;
    const clearsModules = route === '/api/multihog/custom-modules/clear';
    const npcPreferences = route === '/api/multihog/npc-card/preferences/commit';
    const trackerModules = route === '/api/multihog/tracker/modules/commit';
    const writesTracker = clearsModules || npcPreferences;
    const assertCurrent = () => {
        if (!context || context.viewSignal?.aborted || chatId !== activeCampaignId || epoch !== campaignLoadEpoch
            || globalRevision !== context.globalView.revision
            || (chatId && Number(campaignRevisions.get(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG) || 0) !== context.campaignView.revision)
            || (writesTracker && (!context.trackerView || Number(campaignRevisions.get(MULTIHOG_COMPONENTS.TRACKER) || 0) !== context.trackerView.revision))
            || (trackerModules && (!context.schedulerView || Number(campaignRevisions.get(MULTIHOG_COMPONENTS.SCHEDULER) || 0) !== context.schedulerView.revision))) {
            throw Object.assign(new Error('The reviewed catalog context changed. Reopen it before approving.'), { code: 'REVISION_CONFLICT' });
        }
    };
    const retrying = failedWrite?.mutationId === mutationId && !revisionConflict;
    // Theme picker batches register their own drain; do not recursively await that same owner.
    if (!retrying && route !== '/api/multihog/map-theme/commit') await flushStateSaves();
    assertCurrent();
    const prior = retrying ? Promise.allSettled([globalQueue, ...campaignQueues.values()]) : Promise.all([globalQueue, ...campaignQueues.values()]);
    const queued = prior.then(() => {
        assertCurrent();
        return postStateWrite(route, { ...intent, chatId,
            expectedChatRevision: context.chat?.revision, expectedGlobalRevision: context.globalView.revision,
            expectedCampaignRevision: context.campaignView?.revision, mutationId });
    });
    globalQueue = queued;
    if (chatId) campaignQueues.set(`${chatId}\u0000${MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG}`, queued);
    if (writesTracker && chatId) campaignQueues.set(`${chatId}\u0000${MULTIHOG_COMPONENTS.TRACKER}`, queued);
    const result = await queued;
    if (route === '/api/multihog/map-theme/commit' && !validMapThemeAcknowledgement(result, intent.operation, context)) {
        revisionConflict = Object.assign(new Error('Map theme acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (route === '/api/multihog/cyoa/commit' && !validCyoaAcknowledgement(result, intent.operation, context)) {
        revisionConflict = Object.assign(new Error('CYOA acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (trackerModules && (result.ok !== true || result.chatId !== chatId || result.chatRevision !== context.chat.revision
        || JSON.stringify(result.operation) !== JSON.stringify(intent.operation)
        || result.revisions?.['global-config'] !== context.globalView.revision || result.revisions?.scheduler !== context.schedulerView.revision
        || !Number.isSafeInteger(result.revisions?.['campaign-config']) || result.revisions['campaign-config'] < context.campaignView.revision
        || result.revisions['campaign-config'] > context.campaignView.revision + 1)) {
        revisionConflict = Object.assign(new Error('Module panel acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (npcPreferences && (result.ok !== true || result.chatId !== chatId || result.chatRevision !== context.chat.revision
        || Object.entries(intent.values).some(([key, value]) => result.preferences?.[key] !== value)
        || Object.entries({ 'global-config': context.globalView.revision, 'campaign-config': context.campaignView.revision, tracker: context.trackerView.revision })
            .some(([component, before]) => !Number.isSafeInteger(result.revisions?.[component]) || result.revisions[component] < before || result.revisions[component] > before + 1))) {
        revisionConflict = Object.assign(new Error('NPC/card preference acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (route === '/api/multihog/cartridges/commit' && (result.ok !== true || result.chatId !== chatId
        || (['create', 'import'].includes(intent.operation.type) && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result.cartridgeId))
        || (intent.operation.cartridgeId && result.cartridgeId !== intent.operation.cartridgeId)
        || (intent.operation.type !== 'delete' && result.cartridge?.id !== result.cartridgeId)
        || !Number.isSafeInteger(result.revisions?.['global-config']) || result.revisions['global-config'] <= context.globalView.revision
        || (chatId && result.revisions?.['campaign-config'] !== context.campaignView.revision))) {
        revisionConflict = Object.assign(new Error('Cartridge library acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (route === '/api/multihog/cartridges/load' && (result.ok !== true || result.chatId !== chatId
        || result.cartridgeId !== intent.cartridgeId || JSON.stringify(result.groups) !== JSON.stringify(intent.groups)
        || !Number.isSafeInteger(result.revisions?.['global-config']) || result.revisions['global-config'] < context.globalView.revision
        || !Number.isSafeInteger(result.revisions?.['campaign-config']) || result.revisions['campaign-config'] < context.campaignView.revision)) {
        revisionConflict = Object.assign(new Error('Cartridge acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (route === '/api/multihog/custom-modules/commit' || clearsModules) {
        const ids = result.affectedModuleIds, created = result.created;
        const expectedCreated = clearsModules ? [] : intent.operations.filter(op => op.type === 'create');
        const knownIds = clearsModules ? intent.moduleIds : intent.operations.filter(op => op.type !== 'create').map(op => op.moduleId);
        if (result.ok !== true || result.chatId !== chatId || !Array.isArray(ids) || !ids.length
            || new Set(ids).size !== ids.length || ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
            || !Array.isArray(created) || created.length !== expectedCreated.length
            || created.some((row, index) => row.tag !== expectedCreated[index].field.tag || !ids.includes(row.id))
            || knownIds.some(id => !ids.includes(id)) || ids.some(id => !knownIds.includes(id) && !created.some(row => row.id === id))
            || !Number.isSafeInteger(result.revisions?.['global-config']) || result.revisions['global-config'] < context.globalView.revision
            || (chatId && (!Number.isSafeInteger(result.revisions?.['campaign-config']) || result.revisions['campaign-config'] < context.campaignView.revision))
            || (clearsModules && (!Number.isSafeInteger(result.revisions?.tracker) || result.revisions.tracker < context.trackerView.revision))) {
            revisionConflict = Object.assign(new Error('Module acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
            throw revisionConflict;
        }
    }
    if (route === '/api/multihog/custom-fields/approve' && (result.chatId !== chatId
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result.fieldId)
        || result.fieldTag !== intent.field.tag
        || !Number.isSafeInteger(result.revisions?.['global-config'])
        || result.revisions['global-config'] <= context.globalView.revision
        || (chatId && (!Number.isSafeInteger(result.revisions?.['campaign-config'])
            || result.revisions['campaign-config'] <= context.campaignView.revision)))) {
        revisionConflict = Object.assign(new Error('Custom field acknowledgement could not be verified. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
        throw revisionConflict;
    }
    if (epoch !== campaignLoadEpoch || chatId !== activeCampaignId) return { ...result, detached: true };
    try {
        await refreshDatabaseCampaign(chatId, { includeGlobal: true });
        if (epoch === campaignLoadEpoch && chatId === activeCampaignId) {
            for (const [component, revision] of Object.entries(result.revisions || {})) {
                if (!['global-config', 'campaign-config', 'tracker', ...(trackerModules ? ['scheduler'] : [])].includes(component) || !Number.isSafeInteger(revision)
                    || (component === 'global-config' ? globalRevision : Number(campaignRevisions.get(component) || 0)) < revision) {
                    throw new Error('The refreshed catalog/component view is older than its acknowledged commit.');
                }
            }
        }
    } catch (error) {
        revisionConflict = Object.assign(new Error('The catalog change was committed but its view could not refresh. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED', cause: error });
        throw revisionConflict;
    }
    if (epoch !== campaignLoadEpoch || chatId !== activeCampaignId) return { ...result, detached: true };
    if (route === '/api/multihog/cartridges/commit') {
        const record = readStateComponent('global-config', { fields: ['gameCartridges'] }).value.gameCartridges?.find(row => row.id === result.cartridgeId);
        if ((intent.operation.type === 'delete') ? !!record : !record) {
            revisionConflict = Object.assign(new Error('The refreshed cartridge library does not confirm its acknowledgement. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
            throw revisionConflict;
        }
        return { ...result, ...(record ? { cartridge: record } : {}) };
    }
    return result;
}

async function persistGlobalValues(captured, defaults, expectedRevision, mutationId) {
    const requested = Object.keys(captured);
    if (requested.some(key => PANEL_BACKGROUND_FIELDS.includes(key))) {
        await externalizePanelBackgroundImages(captured);
    }
    const snapshot = {};
    for (const key of requested) {
        const value = key === 'cyoaVisualConfig'
            ? cyoaVisualOverrides(captured.cyoaVisualConfig, defaults.cyoaConfig)
            : key === 'gameCartridges'
                ? sparseCartridges(captured.gameCartridges)
                : captured[key];
        if (JSON.stringify(value) === JSON.stringify(defaults[key]) || value === undefined) {
            snapshot[key] = { present: false };
        } else {
            snapshot[key] = { present: true, value: clone(value) };
        }
    }
    dirty = true;
    await enqueueGlobalFieldOperations(snapshot, expectedRevision, mutationId);
    failed = null;
    refreshDirtyFlag();
    statusListener({ unsafe: false });
}

/** Route only the explicit fields; catalog activation belongs to typed server intents. */
export function saveSettingsFields(keys, options = {}) {
    const requested = [...new Set(Array.isArray(keys) ? keys : [keys])];
    try { assertGenericConfigurationFields(requested); }
    catch (error) { return Promise.reject(error); }
    const campaign = requested.filter(key => campaignComponentForKey(key));
    const global = requested.filter(key => !campaignComponentForKey(key));
    return Promise.all([
        campaign.length ? saveCampaignFields(campaign, options) : undefined,
        global.length ? saveGlobalFields(global) : undefined,
    ]).then(() => undefined);
}
/** Test-fixture access to the compatibility projection. Production readers use readStateComponent. */
export function getRuntimeSettings() { return runtimeSettings; }

function freezeComponentView(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freezeComponentView(child);
        Object.freeze(value);
    }
    return value;
}

/**
 * Read one acknowledged authority, never pending editor values or a flat settings mirror.
 * Field selection is checked against the shared schema; only selected values are cloned.
 * Captured views stay immutable across acknowledgement, navigation and future reads.
 * @param {string} component A MULTIHOG_COMPONENTS value.
 * @param {{chatId?: string, fields?: string[]}} options
 */
export function readStateComponent(component, { chatId = activeCampaignId, fields = componentKeys(component) } = {}) {
    if (!Object.values(MULTIHOG_COMPONENTS).includes(component)) throw new TypeError('Unknown state component.');
    const owned = new Set(componentKeys(component));
    if (!Array.isArray(fields) || fields.some(field => !owned.has(field))) {
        throw new TypeError(`Read fields must belong to ${component}.`);
    }
    if (!componentReadsReady) throw Object.assign(new Error('Multihog state is not loaded.'), { code: 'STATE_NOT_READY' });
    const global = component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG;
    if (!global && (!chatId || chatId !== activeCampaignId)) {
        throw Object.assign(new Error('The requested campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
    }
    componentReadDefaults ||= freezeComponentView(buildDefaultSettings());
    const stored = global ? globalValue : campaignValues[component] || {};
    const value = Object.fromEntries([...new Set(fields)].flatMap(field => {
        const source = Object.hasOwn(stored, field) ? stored : componentReadDefaults;
        return Object.hasOwn(source, field) ? [[field, clone(source[field])]] : [];
    }));
    return freezeComponentView({ component, scopeId: global ? 'current' : chatId,
        revision: global ? globalRevision : Number(campaignRevisions.get(component) || 0), value });
}

/** Explicit user-requested reset, never called by ordinary settings saves or bootstrap. */
export async function clearTrackerDocument() {
    await flushStateSaves();
    const chatId = activeCampaignId;
    if (!chatId) throw new Error('No campaign is loaded.');
    const result = await postOperations('/api/multihog/tracker/clear', [],
        Number(campaignRevisions.get(MULTIHOG_COMPONENTS.TRACKER) || 0), { chatId });
    if (activeCampaignId !== chatId) return;
    campaignValues[MULTIHOG_COMPONENTS.TRACKER] = clone(result.value);
    campaignRevisions.set(MULTIHOG_COMPONENTS.TRACKER, result.revision);
    Object.assign(runtimeSettings, result.value);
    trackerHistoryRecords = createTrackerHistorySnapshot(undefined, { chatId, revision: result.revision, epoch: campaignLoadEpoch });
    trackerHistoryView = null;
    notifyManagedMainChanged();
}

export async function resetLoadedStateToFactory() {
    await flushStateSaves();
    const chatId = activeCampaignId;
    const expectedRevisions = { [MULTIHOG_COMPONENTS.GLOBAL_CONFIG]: globalRevision };
    if (chatId) for (const [component, revision] of campaignRevisions) expectedRevisions[component] = revision;
    appStateClient.beginWrite();
    try {
        const response = await appStateClient.post('/api/multihog/configuration/reset', {
            chatId, expectedRevisions, mutationId: crypto.randomUUID(),
        });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.error || 'Configuration reset failed.'), { code: result.code });
        appStateClient.finishWrite();
    } catch (error) {
        appStateClient.failWrite(error);
        throw error;
    }
    await initializeSqliteStateStore({ chatId, onStatus: statusListener });
}

/** Read an acknowledged revision without serializing the settings facade. */
export function getCampaignComponentRevision(chatId, component) {
    if (!chatId || chatId !== activeCampaignId) throw new Error('The requested campaign is not loaded.');
    return Number(campaignRevisions.get(component) || 0);
}

/** Inspect before confirmation; the returned token binds every affected authority. */
export async function inspectCampaignWorldHistory({ chatId = activeCampaignId, includeSkeleton = true } = {}) {
    const epoch = campaignLoadEpoch;
    await flushStateSaves();
    if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The campaign changed before inspection.');
    const response = await appStateClient.post('/api/multihog/world/history/inspect', { chatId, includeSkeleton });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'World History could not be inspected.'), { code: result.code });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The campaign changed during inspection.');
    return clone(result);
}

/** Delete the inspected metadata-tagged rows and reset their state in one server transaction. */
export async function purgeCampaignWorldHistory(inspection, { mutationId = crypto.randomUUID() } = {}) {
    const captured = clone(inspection), chatId = captured?.chatId, epoch = campaignLoadEpoch;
    await flushStateSaves();
    if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The inspected campaign is no longer loaded.');
    const result = await postOperations('/api/multihog/world/history/purge', [], 0,
        { chatId, inspection: captured, confirmation: 'PURGE_WORLD_HISTORY' }, mutationId);
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, ok: false, detached: true };
    try {
        await refreshDatabaseCampaign(chatId);
    } catch (error) {
        revisionConflict = Object.assign(new Error('World History was committed, but its view could not refresh. Reload before editing.'),
            { code: 'STATE_REFRESH_REQUIRED', cause: error });
        return { ...result, refreshRequired: true };
    }
    return result;
}

/** Testing Ground submits deterministic intent; SQLite owns the complete edit. */
export async function commitEvolutionSandboxCommand(command, { chatId = activeCampaignId, siteId, expectedBookRevision } = {}) {
    const epoch = campaignLoadEpoch;
    const intent = clone(command);
    await flushStateSaves();
    if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) {
        throw new Error('The Testing Ground campaign changed before the edit could be queued.');
    }
    const expectedRevisions = Object.fromEntries(['tracker', 'map', 'scheduler', 'campaign-config']
        .map(component => [component, getCampaignComponentRevision(chatId, component)]));
    const result = await postOperations('/api/multihog/evolution/sandbox/commit', [], 0,
        { chatId, expectedRevisions, command: intent, siteId, expectedBookRevision });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, ok: false, detached: true };
    await refreshDatabaseCampaign(chatId);
    return result;
}

async function inspectCampaignPreferences(path, label, { chatId = activeCampaignId } = {}) {
    const epoch = campaignLoadEpoch;
    await flushStateSaves();
    if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error(`The ${label} campaign changed before inspection.`);
    const response = await appStateClient.post(path, { chatId });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || `${label} preferences could not be inspected.`), { code: result.code, status: response.status });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error(`The ${label} campaign changed during inspection.`);
    return clone(result);
}

async function commitCampaignPreferences(path, label, components, input) {
    const captured = clone(input), chatId = captured?.chatId, epoch = campaignLoadEpoch;
    const prior = Promise.all([globalQueue, ...campaignQueues.values()]);
    const queued = prior.catch(() => {}).then(() => {
        if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error(`The inspected ${label} campaign is no longer loaded.`);
        return postStateWrite(path, captured);
    });
    for (const component of components) campaignQueues.set(`${chatId}\u0000${component}`, queued);
    const result = await queued;
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, ok: false, detached: true };
    try { await refreshDatabaseCampaign(chatId); }
    catch (cause) {
        const error = Object.assign(new Error(`${label} preferences were committed, but their view could not refresh. Reload before editing.`),
            { code: 'STATE_REFRESH_REQUIRED', cause });
        failed = revisionConflict = error;
        appStateClient.blockWrites(error);
        statusListener({ unsafe: true, error: error.message });
        throw error;
    }
    return result;
}

export const inspectEvolutionSitePreferences = options => inspectCampaignPreferences('/api/multihog/evolution/sites/inspect', 'Evolution', options);
export const commitEvolutionSitePreferences = input => commitCampaignPreferences('/api/multihog/evolution/sites/commit', 'Evolution', ['map', 'scheduler'], input);
export const inspectSkeletonSources = options => inspectCampaignPreferences('/api/multihog/skeleton/sources/inspect', 'Skeleton', options);
export const commitSkeletonSources = input => commitCampaignPreferences('/api/multihog/skeleton/sources/commit', 'Skeleton', ['map'], input);

export async function inspectPromptRelease({ chatId = activeCampaignId } = {}) {
    const epoch = campaignLoadEpoch;
    await flushStateSaves();
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The prompt-release context changed before inspection.');
    const response = await appStateClient.post('/api/multihog/prompts/release/inspect', { chatId });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Prompt release could not be inspected.'), { code: result.code });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The prompt-release context changed during inspection.');
    return clone(result);
}

export const commitPromptRelease = input => commitPromptIntent(input, false);
export const resetPromptDefaults = input => commitPromptIntent(input, true);
async function commitPromptIntent(input, reset) {
    const captured = clone(input), chatId = captured.chatId, epoch = campaignLoadEpoch;
    const prior = Promise.all([globalQueue, ...campaignQueues.values()]);
    const queued = prior.catch(() => {}).then(() => {
        if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('Reopen the prompt update in the original campaign.');
        return postStateWrite(reset ? '/api/multihog/prompts/reset' : '/api/multihog/prompts/release/commit', captured).then(result => {
            if (result?.ok !== true || result.chatId !== captured.chatId || result.mutationId !== captured.mutationId
                || result.release?.fingerprint !== captured.fingerprint
                || (reset ? result.preset !== captured.preset : JSON.stringify(result.categories) !== JSON.stringify(captured.categories))
                || Object.entries(captured.expectedRevisions).some(([key, revision]) => !Number.isSafeInteger(result.revisions?.[key]) || result.revisions[key] < revision)
                || (captured.autoUpdate !== undefined && result.autoUpdate !== captured.autoUpdate)) {
                failed = revisionConflict = Object.assign(new Error('Prompt-release acknowledgement is invalid. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED' });
                appStateClient.blockWrites(revisionConflict); throw revisionConflict;
            }
            return result;
        });
    });
    globalQueue = queued;
    if (chatId) campaignQueues.set(`${chatId}\u0000campaign-config`, queued);
    const result = await queued;
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, detached: true };
    try { await refreshDatabaseCampaign(chatId, { includeGlobal: true }); }
    catch (cause) {
        failed = revisionConflict = Object.assign(new Error('Prompt update committed, but its view could not refresh. Reload before editing.'), { code: 'STATE_REFRESH_REQUIRED', cause });
        appStateClient.blockWrites(revisionConflict); throw revisionConflict;
    }
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, detached: true };
    return result;
}

export async function loadEvolutionHistory() {
    const chatId = activeCampaignId, epoch = campaignLoadEpoch;
    if (!chatId) throw new Error('Load a campaign before reading Evolution history.');
    const response = await appStateClient.post('/api/multihog/evolution/history/list', { chatId });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Evolution history could not be read.'), { code: result.code });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) throw new Error('The Evolution campaign changed while reading history.');
    return result.history;
}

export async function changeEvolutionHistory(action, target) {
    const chatId = activeCampaignId, epoch = campaignLoadEpoch;
    const captured = clone(target);
    if (!['undo', 'redo', 'clear'].includes(action)) throw new Error('Unknown Evolution history action.');
    await flushStateSaves();
    if (!chatId || chatId !== activeCampaignId || epoch !== campaignLoadEpoch) {
        throw new Error('The Evolution campaign changed before restoring history.');
    }
    const expectedRevisions = Object.fromEntries(['tracker', 'map', 'scheduler', 'campaign-config']
        .map(component => [component, getCampaignComponentRevision(chatId, component)]));
    const result = await postOperations(`/api/multihog/evolution/history/${action}`, [], 0,
        { chatId, expectedRevisions, id: captured?.id, token: captured?.token });
    if (chatId !== activeCampaignId || epoch !== campaignLoadEpoch) return { ...result, ok: false, detached: true };
    await refreshDatabaseCampaign(chatId);
    return result;
}

/** A detached committed view for derived prompts; pending UI edits never enter it. */
export function getCommittedPromptValues() {
    return clone({ ...globalValue, ...Object.assign({}, ...Object.values(campaignValues)) });
}
export function getStateStoreStatus() {
    return { unsafe: Boolean(failed), dirty, pending: Boolean(controllerSaveDrains.size || draftDrainPromise || ownedFieldDrainPromise), error: failed?.message || null };
}

/** Pending controller edits join navigation/generation drains and unregister when acknowledged. */
export function registerStateSaveDrain(drain) {
    if (typeof drain !== 'function') throw new TypeError('A controller save drain is required.');
    const record = { drain };
    controllerSaveDrains.add(record);
    refreshDirtyFlag();
    return () => { controllerSaveDrains.delete(record); refreshDirtyFlag(); };
}

export async function flushStateSaves() {
    if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
    }
    if (draftDrainPromise) await draftDrainPromise;
    if (pendingDraftFields.size) await ensureDraftDrain();
    await drainOwnedFieldsNow();
    while (controllerSaveDrains.size) {
        const records = [...controllerSaveDrains];
        await Promise.all(records.map(record => record.drain()));
        if (records.some(record => controllerSaveDrains.has(record))) {
            throw Object.assign(new Error('A controller did not acknowledge its pending save. Reload before continuing.'), { code: 'CONTROLLER_SAVE_INCOMPLETE' });
        }
    }
    await Promise.all([...campaignQueues.values(), globalQueue]);
}

export async function ensureDatabaseCampaignLoaded(chatId) {
    const id = String(chatId || '');
    if (id === activeCampaignId) return true;
    const epoch = ++campaignLoadEpoch;
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign load failed.');
    const next = {};
    const history = createTrackerHistorySnapshot(data.history, { chatId: id,
        revision: Number(data.campaign?.tracker?.revision || 0), epoch });
    applyCampaignState(next, mergeCampaignComponents(data.campaign),
        globalValue.cyoaVisualConfig);
    if (!next.lorebookScopeId) next.lorebookScopeId = id;
    await loadLoreScope(next);
    if (epoch !== campaignLoadEpoch) return false;
    applyCampaignState(runtimeSettings, next, globalValue.cyoaVisualConfig);
    hydrateRuntimeView(runtimeSettings);
    applyLoreScope(runtimeSettings, { value: next, revision: next.__lorebookScopeRevision });
    activeCampaignId = id;
    trackerHistoryRecords = history;
    trackerHistoryView = null;
    campaignValues = Object.fromEntries(Object.entries(data.campaign || {})
        .map(([component, document]) => [component, clone(document?.value || {})]));
    campaignRevisions.clear();
    for (const [component, document] of Object.entries(data.campaign || {})) {
        campaignRevisions.set(component, Number(document?.revision || 0));
    }
    notifyManagedMainChanged();
    return Object.values(data.campaign || {}).some(document => Number(document?.revision || 0) > 0);
}

/** History is a read-only view of bounded SQLite rows, never a browser undo authority. */
export function readTrackerHistoryView({ chatId = activeCampaignId } = {}) {
    if (!componentReadsReady || !chatId || chatId !== activeCampaignId || trackerHistoryRecords?.chatId !== chatId
        || trackerHistoryRecords.epoch !== campaignLoadEpoch) throw new Error('The requested Tracker history is not loaded.');
    return Object.freeze({ ...trackerHistoryRecords, stale: trackerHistoryRecords.revision !== Number(campaignRevisions.get('tracker') || 0) });
}

export async function refreshTrackerHistory(chatId = activeCampaignId) {
    const id = String(chatId || '');
    const epoch = campaignLoadEpoch;
    await flushStateSaves();
    const response = await appStateClient.post('/api/multihog/tracker/history/list', { chatId: id });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Tracker history could not be loaded.');
    if (id !== activeCampaignId || epoch !== campaignLoadEpoch || result.chatId !== id
        || !Number.isSafeInteger(result.revision) || result.revision !== Number(campaignRevisions.get('tracker') || 0)
        || typeof result.token !== 'string' || !result.token || result.token.length > 512) {
        throw new Error('The campaign changed while loading history. Reload before restoring.');
    }
    const history = createTrackerHistorySnapshot(result.history, { chatId: id, epoch, revision: result.revision });
    trackerHistoryView = { chatId: id, epoch, revision: result.revision, token: result.token };
    trackerHistoryRecords = history;
    return result;
}

export async function restoreTrackerHistory(index, action = 'undo') {
    const view = trackerHistoryView;
    if (!view || view.chatId !== activeCampaignId || view.epoch !== campaignLoadEpoch) throw new Error('Reload Tracker history before restoring.');
    await flushStateSaves();
    if (view.chatId !== activeCampaignId || view.epoch !== campaignLoadEpoch
        || Number(campaignRevisions.get('tracker') || 0) !== view.revision) {
        throw new Error('The live Tracker changed. Reload history before restoring.');
    }
    const queueKey = `${view.chatId}\u0000tracker`;
    const prior = campaignQueues.get(queueKey) || Promise.resolve();
    const queued = prior.then(async () => {
        if (view.chatId !== activeCampaignId || view.epoch !== campaignLoadEpoch
            || Number(campaignRevisions.get('tracker') || 0) !== view.revision) {
            throw new Error('The live Tracker changed. Reload history before restoring.');
        }
        const before = clone(campaignValues.tracker || {});
        const result = await postOperations(`/api/multihog/tracker/history/${action}`, [], view.revision,
            { chatId: view.chatId, token: view.token, index });
        if (activeCampaignId !== view.chatId || view.epoch !== campaignLoadEpoch) return false;
        campaignRevisions.set('tracker', Number(result.revision));
        campaignValues.tracker = clone(result.value);
        // Keep edits typed while the restore was in flight. Their queued write
        // follows this acknowledgement and uses the newly committed revision.
        for (const [key, value] of Object.entries(result.value)) {
            if (JSON.stringify(runtimeSettings[key]) === JSON.stringify(before[key])) runtimeSettings[key] = clone(value);
        }
        return true;
    });
    campaignQueues.set(queueKey, queued);
    if (!await queued) return false;
    await refreshTrackerHistory(view.chatId);
    return true;
}

export async function redoTrackerHistory() {
    const view = await refreshTrackerHistory();
    if (!view.redoCount) return false;
    return restoreTrackerHistory(0, 'redo');
}

/**
 * Adopt campaign components, normalized history, and lore scope committed by
 * server-owned jobs. Overlapping unacknowledged edits fail closed; never
 * silently rebase a pending write onto the server's newer revision.
 */
export async function refreshDatabaseCampaign(chatId, { includeGlobal = false, force = false } = {}) {
    const id = String(chatId || '');
    const unchanged = { refreshed: false, components: [], loreScopeChanged: false };
    if (id !== activeCampaignId) return unchanged;
    const epoch = campaignLoadEpoch;
    if (revisionConflict) throw revisionConflict;
    await Promise.all([...campaignQueues.values(), globalQueue]);
    const response = await appStateClient.post('/api/multihog/bootstrap', { chatId: id });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign refresh failed.');
    const loreScope = await fetchLoreScope(runtimeSettings);
    // An owned-field save may have started while these reads were in flight.
    // Wait for its acknowledgement before comparing, never overwrite its newer revision.
    await Promise.all([...campaignQueues.values(), globalQueue]);
    if (id !== activeCampaignId || epoch !== campaignLoadEpoch) return unchanged;

    const pending = new Set([
        ...[...pendingOwnedFields.entries()].filter(([, field]) => !field.chatId || field.chatId === id).map(([key]) => key),
        ...[...pendingDraftFields.entries()].filter(([, field]) => field.chatId === id).map(([key]) => key),
    ]);
    const defaults = buildDefaultSettings();
    const incomingGlobalRevision = Number(data.global?.revision || 0);
    const globalChanged = includeGlobal && (force ? incomingGlobalRevision !== globalRevision : incomingGlobalRevision > globalRevision);
    const changed = Object.entries(data.campaign || {}).filter(([component, document]) => force
        || Number(document?.revision || 0) > Number(campaignRevisions.get(component) || 0));
    const historyRevision = Number(data.campaign?.tracker?.revision || 0);
    const history = trackerHistoryRecords?.revision !== historyRevision
        || changed.some(([component]) => [MULTIHOG_COMPONENTS.TRACKER, MULTIHOG_COMPONENTS.MAP].includes(component))
        ? createTrackerHistorySnapshot(data.history, { chatId: id, epoch, revision: historyRevision }) : null;
    // Lore/player labels can change without a visual write. Refresh only generated
    // identity/name views at the same acknowledged revision, never the stored payload.
    const visualDocument = data.campaign?.[MULTIHOG_COMPONENTS.VISUAL];
    if (visualDocument && Number(visualDocument.revision || 0) === Number(campaignRevisions.get(MULTIHOG_COMPONENTS.VISUAL) || 0)) {
        const visualValue = campaignValues[MULTIHOG_COMPONENTS.VISUAL] || {};
        for (const field of ['customPortraits', 'customLocationImages', 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId']) {
            const projected = clone(visualDocument.value?.[field] || {});
            visualValue[field] = projected;
            runtimeSettings[field] = clone(projected);
        }
        campaignValues[MULTIHOG_COMPONENTS.VISUAL] = visualValue;
    }
    const overlaps = changed.some(([component]) => componentKeys(component).some(key => pending.has(key)))
        || (globalChanged && [...pending].some(key => !campaignComponentForKey(key)));
    if (overlaps && (changed.length || globalChanged)) {
        revisionConflict = new Error('Committed state changed while local edits were pending. Reload before editing.');
        revisionConflict.code = 'REVISION_CONFLICT';
        failed = revisionConflict;
        statusListener({ unsafe: true, error: failed.message });
        // This is a read-side conflict, not a failed write: don't decrement the write counter.
        appStateClient.blockWrites?.(revisionConflict);
        throw revisionConflict;
    }
    if (globalChanged) {
        const next = applyTopLevelOverrides(defaults, data.global.value || {});
        hydrateRuntimeView(next);
        const excluded = new Set([...CAMPAIGN_STATE_KEYS, ...LORE_SCOPE_STATE_KEYS, ...BROWSER_UI_STATE_KEYS,
            ...NORMALIZED_HISTORY_STATE_KEYS, 'factoryVersion', 'customizedPaths']);
        for (const key of new Set([...Object.keys(globalValue), ...Object.keys(next)])) {
            if (excluded.has(key)) continue;
            if (next[key] === undefined) delete runtimeSettings[key];
            else runtimeSettings[key] = clone(next[key]);
        }
        globalValue = clone(data.global.value || {});
        globalRevision = Number(data.global.revision || 0);
        const visuals = globalValue.cyoaVisualConfig || defaults.cyoaConfig;
        for (const key of CYOA_VISUAL_CONFIG_KEYS) runtimeSettings.cyoaConfig[key] = clone(visuals[key] ?? defaults.cyoaConfig[key]);
    }
    const components = [];
    for (const [component, document] of changed) {
        const revision = Number(document?.revision || 0);
        const value = document?.value || {};
        for (const key of componentKeys(component)) {
            const next = Object.hasOwn(value, key) ? value[key] : defaults[key];
            if (key === 'cyoaConfig') {
                const visuals = Object.fromEntries(CYOA_VISUAL_CONFIG_KEYS
                    .filter(visualKey => Object.hasOwn(runtimeSettings.cyoaConfig || {}, visualKey))
                    .map(visualKey => [visualKey, runtimeSettings.cyoaConfig[visualKey]]));
                runtimeSettings.cyoaConfig = { ...campaignCyoaConfig(next), ...visuals };
            } else if (next === undefined) {
                delete runtimeSettings[key];
            } else {
                runtimeSettings[key] = clone(next);
            }
        }
        campaignValues[component] = clone(value);
        campaignRevisions.set(component, revision);
        components.push(component);
    }
    if (history) { trackerHistoryRecords = history; trackerHistoryView = null; }
    const loreScopeChanged = Number(loreScope.revision || 0) !== Number(runtimeSettings.__lorebookScopeRevision || 0);
    if (loreScopeChanged) applyLoreScope(runtimeSettings, loreScope);
    if (components.length || globalChanged) notifyManagedMainChanged();
    bootstrapEventCursor = Number(data.eventCursor || 0);
    return { refreshed: Boolean(components.length || loreScopeChanged || globalChanged), components, loreScopeChanged,
        ...(includeGlobal ? { globalChanged, eventCursor: bootstrapEventCursor } : {}) };
}

export function getBootstrapEventCursor() { return bootstrapEventCursor; }

export function getActiveDatabaseCampaignId() { return activeCampaignId; }
export function isDatabaseCampaignActive(chatId) { return String(chatId || '') === activeCampaignId; }

export function installDatabaseChatChangeGuard(beforeSwitch = async () => {}) {
    appStateClient.registerChatChangeGuard({
        before: async destinationId => {
            const currentId = activeCampaignId;
            if (currentId !== destinationId) {
                if (currentId) await beforeSwitch(currentId);
                await flushStateSaves();
            }
            // The arriving campaign is loaded only by the typed core notification
            // after its chat load succeeds. A failed chat load cannot publish state.
        },
        after: async () => {},
    });
}

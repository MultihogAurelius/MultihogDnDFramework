import { appStateClient } from '../../../../app-state-client.js';
import {
    mergeLiveProjectionIntoCampaign,
    preserveStoredImageMaps,
    shouldPreserveStoredImageMaps,
} from './campaign-split.js';
import { getPortraitMapMutationEpoch } from './portrait-chat-scope.js';

const CAMPAIGN_KEYS = [
    'currentMemo', 'combatDefeatedUi', 'memoPersistedAt', 'memoPersistedBy', 'memoHistory',
    'dungeonMapHistory', 'lastDelta', 'customPortraits', 'customLocationImages', 'modules',
    'blockOrder', 'stockPrompts', 'quests', 'historyIndex', 'activeRouterKeys', 'activeWorldKeys',
    'keywordActivatedKeys', 'routerLog', 'routerCampaignPrefix', 'routerLookback',
    'routerLastRunChatLength', 'routerLastRunAt', 'mapUpdaterLastRunChatLength', 'mapUpdaterLastRunAt',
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
    'worldProgressionHistoryLookback', 'worldProgressionInjectionPosition', 'worldProgressionInjectionDepth',
    'worldProgressionInjectionRole', 'worldProgressionLocationsPerReport', 'worldProgressionLocationRandomize',
    'worldProgressionLocationLastAdvanced', 'worldProgressionSkeletonFactions',
    'worldProgressionSkeletonLocations', 'worldProgressionSkeletonConflicts',
    'worldProgressionLastFiredAtMinutes', 'worldProgressionLastFiredPeriodLabel',
    'worldProgressionSkeletonAtmosphereSummary', 'worldProgressionSkeletonAtmosphereLookback',
    'worldProgressionSkeletonUseExisting', 'worldProgressionSkeletonUseLorebooks',
    'worldProgressionSkeletonLorebookFilter', 'worldProgressionSkeletonLorebookOnly',
    'worldProgressionConsolidateEnabled', 'worldProgressionConsolidateInterval',
    'worldProgressionExclusionList', 'use24hTime', 'useDdMmYyFormat', 'initialDate', 'initialTime',
    'npcRelationshipMax', 'npcRelationshipValues', 'npcRelationshipLog', 'setup',
];

let settingsRoot;
let moduleName;
let globalRevision = 0;
let globalSerialized = '';
const campaignRevisions = new Map();
const campaignSerialized = new Map();
const persistedPortraitEpoch = new Map();
let drainPromise = null;
let pendingSnapshot = null;
let pendingReason = null;
let dirty = false;
let failed = null;
let frozen = false;
let statusListener = () => {};

function clone(value) {
    return JSON.parse(JSON.stringify(value ?? {}));
}

function splitRuntime(settings, chatId) {
    const global = clone(settings);
    const states = global.chatStates && typeof global.chatStates === 'object' ? global.chatStates : {};
    const campaign = chatId ? mergeLiveProjectionIntoCampaign(global, states[chatId], CAMPAIGN_KEYS) : null;
    delete global.chatStates;
    delete global.chatStateProjectionOwner;
    for (const key of CAMPAIGN_KEYS) delete global[key];
    return { global, campaign };
}

function parseSerializedCampaign(serialized) {
    if (!serialized) return {};
    try {
        const value = JSON.parse(serialized);
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
}

function restoreImageMapsToLive(chatId, campaign) {
    const live = settingsRoot?.[moduleName];
    if (!live || !chatId || !campaign) return;
    if (!live.chatStates || typeof live.chatStates !== 'object') live.chatStates = {};
    const partition = live.chatStates[chatId] && typeof live.chatStates[chatId] === 'object'
        ? live.chatStates[chatId]
        : {};
    preserveStoredImageMaps(partition, campaign);
    live.chatStates[chatId] = partition;
    const active = String(live.chatStateProjectionOwner || SillyTavern.getContext().getCurrentChatId?.() || '');
    if (active === chatId) preserveStoredImageMaps(live, campaign);
}

function projectCampaign(settings, chatId, campaign) {
    if (!chatId || !campaign) return;
    if (!settings.chatStates) settings.chatStates = {};
    settings.chatStates[chatId] = clone(campaign);
    for (const key of CAMPAIGN_KEYS) {
        if (Object.hasOwn(campaign, key)) settings[key] = clone(campaign[key]);
    }
    settings.chatStateProjectionOwner = chatId;
}

async function sendDocument(url, value, expectedRevision, checkpointReason, extra = {}) {
    appStateClient.beginWrite();
    try {
        const response = await appStateClient.post(url, {
            ...extra,
            value,
            expectedRevision,
            mutationId: crypto.randomUUID(),
            checkpointReason,
        });
        const result = await response.json().catch(() => ({}));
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

async function persistSnapshot(settings, checkpointReason = 'interval') {
    const chatId = String(settings.chatStateProjectionOwner || SillyTavern.getContext().getCurrentChatId?.() || '');
    const split = splitRuntime(settings, chatId);
    const nextGlobalSerialized = JSON.stringify(split.global);
    if (nextGlobalSerialized !== globalSerialized) {
        const result = await sendDocument('/api/app-state/multihog/global/save', split.global, globalRevision, checkpointReason);
        globalRevision = Number(result.revision);
        globalSerialized = nextGlobalSerialized;
    }
    if (chatId && split.campaign) {
        const mutationEpoch = getPortraitMapMutationEpoch(chatId);
        const allowEmptyImageMaps = !shouldPreserveStoredImageMaps({
            checkpointReason,
            mutationEpoch,
            persistedEpoch: persistedPortraitEpoch.get(chatId) || 0,
        });
        if (!allowEmptyImageMaps) {
            const restored = preserveStoredImageMaps(split.campaign, parseSerializedCampaign(campaignSerialized.get(chatId)));
            if (restored) restoreImageMapsToLive(chatId, split.campaign);
        }
        const nextCampaignSerialized = JSON.stringify(split.campaign);
        if (nextCampaignSerialized !== campaignSerialized.get(chatId)) {
            const result = await sendDocument('/api/app-state/multihog/campaign/save', split.campaign,
                campaignRevisions.get(chatId) || 0, checkpointReason, { chatId, allowEmptyImageMaps });
            campaignRevisions.set(chatId, Number(result.revision));
            campaignSerialized.set(chatId, nextCampaignSerialized);
        }
        persistedPortraitEpoch.set(chatId, mutationEpoch);
    }
    dirty = false;
    failed = null;
    statusListener({ unsafe: false });
}

export async function initializeDurablePersistence(options) {
    settingsRoot = options.settingsRoot;
    moduleName = options.moduleName;
    statusListener = options.onStatus || (() => {});
    const response = await appStateClient.post('/api/app-state/multihog/bootstrap', { chatId: options.chatId });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.global) throw new Error(data.error || 'Multihog database bootstrap failed.');

    const runtime = clone(data.global.value);
    runtime.chatStates = {};
    globalRevision = Number(data.global.revision);
    globalSerialized = JSON.stringify(data.global.value);
    for (const document of data.campaigns || []) {
        runtime.chatStates[document.key] = clone(document.value);
        campaignRevisions.set(document.key, Number(document.revision));
        campaignSerialized.set(document.key, JSON.stringify(document.value));
        persistedPortraitEpoch.set(document.key, getPortraitMapMutationEpoch(document.key));
    }
    projectCampaign(runtime, options.chatId, runtime.chatStates[options.chatId]);
    settingsRoot[moduleName] = runtime;
    appStateClient.markMultihogLoaded();
    statusListener({ unsafe: false });
    return { source: 'sqlite', revision: globalRevision, campaignCount: data.campaignCount, needsCheckpoint: false };
}

export function markPersistenceDirty() { dirty = true; }
export function recordMemoDraft() { dirty = true; }
export function shouldBlockPersistenceUnload() { return Boolean(dirty || drainPromise || failed); }
export function getPersistenceStatus() { return { unsafe: Boolean(failed), dirty, pending: Boolean(drainPromise), error: failed?.message || null }; }

export function checkpointMultihogState(settings, options = {}) {
    dirty = true;
    pendingSnapshot = clone(settings);
    pendingReason = options.reason || options.checkpointReason || pendingReason || 'interval';
    if (!drainPromise) {
        drainPromise = (async () => {
            while (pendingSnapshot) {
                const snapshot = pendingSnapshot;
                const reason = pendingReason || 'interval';
                pendingSnapshot = null;
                pendingReason = null;
                await persistSnapshot(snapshot, reason);
            }
        })().finally(() => { drainPromise = null; });
    }
    return drainPromise;
}

export async function flushCheckpoint(options = {}) {
    if (drainPromise) await drainPromise;
    if (dirty && settingsRoot?.[moduleName]) {
        await checkpointMultihogState(settingsRoot[moduleName], { reason: options.reason || 'manual' });
    }
}

export async function ensureDatabaseCampaignLoaded(chatId) {
    if (!chatId || settingsRoot?.[moduleName]?.chatStates?.[chatId]) return;
    const response = await appStateClient.post('/api/app-state/multihog/campaign/get', { chatId });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Campaign load failed.');
    const document = data.document;
    if (!document) return;
    settingsRoot[moduleName].chatStates[chatId] = clone(document.value);
    campaignRevisions.set(chatId, Number(document.revision));
    campaignSerialized.set(chatId, JSON.stringify(document.value));
}

export function setDatabasePersistenceFrozen(value) {
    frozen = Boolean(value);
    document.documentElement.dataset.multihogPersistenceFrozen = String(frozen);
}

export function installDatabaseChatChangeGuard(saveCurrent) {
    if (!document.documentElement.dataset.multihogFreezeGuardInstalled) {
        document.documentElement.dataset.multihogFreezeGuardInstalled = 'true';
        const block = event => {
            if (!frozen) return;
            const target = event.target;
            if (!(target instanceof Element) || !target.closest('#rpg-tracker-panel, #rt-settings-overlay, .rpg-tracker-settings')) return;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        document.addEventListener('beforeinput', block, true);
        document.addEventListener('change', block, true);
        document.addEventListener('click', block, true);
    }
    appStateClient.registerChatChangeGuard({
        before: async destinationId => {
            const currentId = String(SillyTavern.getContext().getCurrentChatId?.() || '');
            if (currentId && currentId !== destinationId) {
                await Promise.resolve(saveCurrent(true, 0, 'chat-switch'));
                await flushCheckpoint({ reason: 'chat-switch' });
            }
            if (destinationId) await ensureDatabaseCampaignLoaded(destinationId);
            setDatabasePersistenceFrozen(true);
        },
        after: async () => setDatabasePersistenceFrozen(false),
    });
}

/**
 * Campaign persistence façade.
 *
 * Campaign data lives directly in the active SQLite campaign document. These
 * helpers remain as the stable call surface used by feature modules; they no
 * longer create browser partitions, recovery journals, or timestamped views.
 */

import { getSettings } from './settings.js';
import { runtimeState } from '../app/runtime-state.js';
import { saveCampaignFields, saveMemoDocument } from './sqlite-state-store.js';

const WORLD_TIMER_FIELDS = Object.freeze([
    'worldProgressionLocationLastAdvanced',
    'worldProgressionLastFiredAtMinutes',
    'worldProgressionLastFiredPeriodLabel',
]);
const MAP_EVOLUTION_FIELDS = Object.freeze([
    'mapEvolutionLastFiredBySite', 'mapEvolutionTickScope', 'mapEvolutionTickCount',
    'mapEvolutionTickRandomize', 'mapEvolutionIntervalHoursBySite',
    'mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite', 'mapEvolutionLastSiteRoot',
    'mapEvolutionPendingExitRoot', 'mapEvolutionSelectedRoots',
    'mapEvolutionWorldReportLookback', 'mapEvolutionWorldReportApplications',
]);
const RELATIONSHIP_FIELDS = Object.freeze(['npcRelationshipValues', 'npcRelationshipLog']);
const VISUAL_FIELDS = Object.freeze([
    'customPortraits', 'customLocationImages', 'lastImmersionSceneArtPath', 'lastImmersionSceneArtChatLen',
]);
const MAP_UPDATER_DIRECT_FIELDS = Object.freeze([
    'mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen',
]);

/** Active chat id — prefer the id already accepted by the campaign store. */
export function getActiveChatId() {
    const context = SillyTavern.getContext();
    return runtimeState.currentChatId || context.getCurrentChatId?.() || context.chatId || null;
}

function persistFields(fields, chatId = getActiveChatId()) {
    const write = saveCampaignFields(fields, { chatId });
    void write.catch(() => {
        // The state store records the failure and blocks unsafe follow-up writes.
    });
    // Observing a fire-and-forget failure must not turn an awaited write into success.
    return write;
}

export function persistWorldProgressionTimer() {
    return persistFields(WORLD_TIMER_FIELDS);
}

export function persistRouterLastRunWatermark(length) {
    getSettings().routerLastRunChatLength = length;
    return persistFields('routerLastRunChatLength');
}

export function persistRouterLastRunTimestamp(epochMs = Date.now()) {
    getSettings().routerLastRunAt = epochMs;
    return persistFields('routerLastRunAt');
}

export function persistMapUpdaterLastRunWatermark(length) {
    getSettings().mapUpdaterLastRunChatLength = length;
    return persistFields('mapUpdaterLastRunChatLength');
}

export function persistMapUpdaterLastRunTimestamp(epochMs = Date.now()) {
    getSettings().mapUpdaterLastRunAt = epochMs;
    return persistFields('mapUpdaterLastRunAt');
}

export function persistMapEvolutionState() {
    return persistFields(MAP_EVOLUTION_FIELDS);
}

export function persistRelationshipState(chatId = getActiveChatId()) {
    return persistFields(RELATIONSHIP_FIELDS, chatId);
}

export function persistQuestState(chatId = getActiveChatId()) {
    const settings = getSettings();
    persistFields('quests', chatId);
    void saveMemoDocument(settings.currentMemo, 0).catch(() => {
        // The memo queue records the failure and preserves the pending value.
    });
}

export function persistVisualState(chatId = getActiveChatId()) {
    return persistFields(VISUAL_FIELDS, chatId);
}

export function persistCompanionState(chatId = getActiveChatId()) {
    // Navigation/branch callers must observe the real acknowledgement or failure.
    return saveCampaignFields('adventureCompanion', { chatId });
}

export function persistDungeonRevealState(chatId = getActiveChatId()) {
    return persistFields('dungeonMapRevealAll', chatId);
}

export function persistMapUpdaterDirectSettings(chatId = getActiveChatId()) {
    return persistFields(MAP_UPDATER_DIRECT_FIELDS, chatId);
}

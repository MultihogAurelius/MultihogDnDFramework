/**
 * Campaign persistence façade.
 *
 * Campaign data lives directly in the active SQLite campaign document. These
 * helpers remain as the stable call surface used by feature modules; they no
 * longer create browser partitions, recovery journals, or timestamped views.
 */

import { getSettings } from './settings.js';
import { saveSettings as requestSettingsSave } from '../app/runtime-bridge.js';

/** Active chat id — prefer the id already accepted by the campaign store. */
export function getActiveChatId() {
    const context = SillyTavern.getContext();
    const tracked = typeof globalThis._rpgCurrentChatId === 'function'
        ? globalThis._rpgCurrentChatId()
        : null;
    return tracked || context.getCurrentChatId?.() || context.chatId || null;
}

function persistCampaign() {
    const chatId = getActiveChatId();
    if (chatId) saveChatState(chatId);
    else void requestSettingsSave();
}

export function persistWorldProgressionTimer() {
    persistCampaign();
}

export function persistRouterLastRunWatermark(length) {
    getSettings().routerLastRunChatLength = length;
    persistCampaign();
}

export function persistRouterLastRunTimestamp(epochMs = Date.now()) {
    getSettings().routerLastRunAt = epochMs;
    persistCampaign();
}

export function persistMapUpdaterLastRunWatermark(length) {
    getSettings().mapUpdaterLastRunChatLength = length;
    persistCampaign();
}

export function persistMapUpdaterLastRunTimestamp(epochMs = Date.now()) {
    getSettings().mapUpdaterLastRunAt = epochMs;
    persistCampaign();
}

export function persistMapUpdaterState() {
    persistCampaign();
}

export function persistMapEvolutionState() {
    persistCampaign();
}

/**
 * Queue the live campaign for its revisioned SQLite save.
 * `skipDiskWrite` remains for nested-save call-site compatibility.
 */
export function saveChatState(chatId, options = {}) {
    if (!chatId) return;
    if (typeof globalThis._rpgFlushRawMemoChanges === 'function') {
        globalThis._rpgFlushRawMemoChanges();
    }
    if (!options.skipDiskWrite) void requestSettingsSave();
}

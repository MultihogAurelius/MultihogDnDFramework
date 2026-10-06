/**
 * Live access to the first-party Multihog state.
 *
 * The SQLite runtime is a clean break: this module fills current factory
 * defaults and validates current values. It intentionally does not interpret
 * or migrate extension-era settings payloads.
 */

import { buildDefaultSettings, FACTORY_SETTINGS_VERSION } from './defaults.js';
import { bindGetSettings } from './settings-ref.js';
import { normalizeMapTheme, normalizeSavedMapThemePresets } from './map-themes.js';
import { getRuntimeSettings } from './sqlite-state-store.js';

const RETIRED_KEYS = Object.freeze([
    'chatStates',
    'chatStateProjectionOwner',
    '_persistence',
    'routerHistory',
    'profiles',
    'activeProfile',
    'memoPersistedAt',
    'memoPersistedBy',
    'lastSeenPromptDefaultsSnapshot',
    'stashedMainSysprompt',
    'mainSyspromptBackupEnabled',
    'syspromptStashArmed',
    'mainSyspromptBackupTs',
    'chatSetupCatalogVersion',
    'portraitsFileStorageVersion',
    'routerWatermarkBaselinePending',
]);

const BOOLEAN_UI_STATE = Object.freeze({
    rpg_tracker_collapsed: 'trackerCollapsed',
    rpg_tracker_agent_collapsed: 'agentCollapsed',
    rpg_tracker_agent_keys_collapsed: 'agentKeysCollapsed',
    rpg_tracker_rendered_view_active: 'renderedViewActive',
    rpg_tracker_agent_settings_open: 'agentSettingsOpen',
    rpg_tracker_agent_modules_open: 'agentModulesOpen',
    rpg_tracker_agent_console_open: 'agentConsoleOpen',
    rpg_tracker_agent_map_evo_open: 'agentMapEvolutionOpen',
    rpg_tracker_agent_world_open: 'agentWorldOpen',
});

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
let readingSettings = false;

function fillMissing(target, defaults) {
    for (const [key, value] of Object.entries(defaults)) {
        if (target[key] === undefined) {
            target[key] = clone(value);
        } else if (isPlainObject(target[key]) && isPlainObject(value)) {
            fillMissing(target[key], value);
        }
    }
}

function clampInteger(value, fallback, min, max) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function loadBrowserUiState(settings) {
    try {
        for (const [storageKey, field] of Object.entries(BOOLEAN_UI_STATE)) {
            const stored = localStorage.getItem(storageKey);
            if (stored === null) localStorage.setItem(storageKey, String(Boolean(settings[field])));
            else settings[field] = stored === 'true';
        }

        const terminalTab = localStorage.getItem('rpg_tracker_agent_terminal_tab');
        const validTabs = ['state_tracker', 'lorebook_agent', 'map_updater', 'map_evolution', 'map_architect'];
        if (terminalTab === null) {
            localStorage.setItem('rpg_tracker_agent_terminal_tab', String(settings.agentTerminalTab || 'lorebook_agent'));
        } else {
            settings.agentTerminalTab = validTabs.includes(terminalTab) ? terminalTab : 'lorebook_agent';
        }

        const contentMode = localStorage.getItem('rpg_tracker_content_mode');
        if (contentMode === null) {
            localStorage.setItem('rpg_tracker_content_mode', settings.trackerContentMode || 'tracker');
        } else {
            settings.trackerContentMode = contentMode === 'agent' ? 'agent' : 'tracker';
        }
    } catch {
        // UI storage may be unavailable in private or embedded browser contexts.
    }
}

function normalizeCurrentSettings(settings) {
    settings.settingsVersion = FACTORY_SETTINGS_VERSION;
    settings.mapEvolutionCompressEnabled = settings.mapEvolutionCompressEnabled !== false;
    settings.mapEvolutionCompressThreshold = clampInteger(settings.mapEvolutionCompressThreshold, 10000, 500, 100000);
    settings.mapEvolutionNarratorCommitTokens = clampInteger(settings.mapEvolutionNarratorCommitTokens, 2000, 200, 20000);

    const tickScope = String(settings.mapEvolutionTickScope || '').trim().toLowerCase();
    settings.mapEvolutionTickScope = ['active', 'count', 'all', 'selected'].includes(tickScope) ? tickScope : 'all';
    settings.mapEvolutionTickCount = clampInteger(settings.mapEvolutionTickCount, 2, 0, 50);
    settings.mapEvolutionTickRandomize = settings.mapEvolutionTickRandomize !== false;
    if (!Array.isArray(settings.mapEvolutionSelectedRoots)) settings.mapEvolutionSelectedRoots = [];

    settings.mapEvolutionIntervalHours = clampInteger(settings.mapEvolutionIntervalHours, 8, 1, 168);
    settings.mapEvolutionOnSiteIntervalHours = clampInteger(settings.mapEvolutionOnSiteIntervalHours, 1, 0, 168);
    settings.mapEvolutionOnSiteIntervalMinutes = clampInteger(settings.mapEvolutionOnSiteIntervalMinutes, 0, 0, 59);
    settings.mapEvolutionOnSitePreset = settings.mapEvolutionOnSitePreset === 'standard' ? 'standard' : 'dynamic';
    settings.mapEvolutionLookback = clampInteger(settings.mapEvolutionLookback, 20, 0, 100);
    settings.mapEvolutionWorldReportLookback = clampInteger(settings.mapEvolutionWorldReportLookback, 5, 1, 20);

    for (const key of [
        'mapEvolutionIntervalHoursBySite',
        'mapEvolutionBacklogBySite',
        'mapEvolutionThreadsBySite',
        'mapEvolutionWorldReportApplications',
        'worldProgressionLocationLastAdvanced',
    ]) {
        if (!isPlainObject(settings[key])) settings[key] = {};
    }

    settings.dungeonMapRevealAll = Boolean(settings.dungeonMapRevealAll);
    settings.mapTheme = normalizeMapTheme(settings.mapTheme);
    settings.savedMapThemePresets = normalizeSavedMapThemePresets(settings.savedMapThemePresets);
    settings.activeMapThemePresetId = typeof settings.activeMapThemePresetId === 'string'
        ? settings.activeMapThemePresetId
        : '';
    settings.worldProgressionLocationsPerReport = clampInteger(settings.worldProgressionLocationsPerReport, 3, 1, 12);
    settings.worldProgressionLocationRandomize = settings.worldProgressionLocationRandomize !== false;
}

export function getSettings() {
    const settings = getRuntimeSettings();
    if (readingSettings) return settings;
    readingSettings = true;
    try {
        fillMissing(settings, buildDefaultSettings());
        for (const key of RETIRED_KEYS) delete settings[key];
        loadBrowserUiState(settings);
        normalizeCurrentSettings(settings);
        return settings;
    } finally {
        readingSettings = false;
    }
}

export function getBarBackground(barId, defaultBackground, pct = null) {
    if (!barId) return defaultBackground;
    const cfg = getSettings().barColors?.[barId];
    if (!cfg) {
        const isHP = barId.endsWith(':HP') || barId.includes(':HPBAR');
        if (isHP && pct !== null && (defaultBackground === '#00ffaa' || defaultBackground == null)) {
            return pct > 60 ? '#00ffaa' : pct > 30 ? '#ffaa00' : '#ff5555';
        }
        return defaultBackground;
    }
    if (typeof cfg === 'string') return cfg;
    if (cfg.mode === 'gradient') return `linear-gradient(90deg, ${cfg.color}, ${cfg.color2 || cfg.color})`;
    if (cfg.mode === 'dynamic') {
        const value = pct === null ? 100 : pct;
        return value > 60 ? '#00ffaa' : value > 30 ? '#ffaa00' : '#ff5555';
    }
    return cfg.color;
}

export function getBarShowAsPercentage(barId) {
    const cfg = barId ? getSettings().barColors?.[barId] : null;
    return Boolean(cfg && typeof cfg === 'object' && cfg.showAsPercentage);
}

export function getBarAnimateChanges(barId) {
    const cfg = barId ? getSettings().barColors?.[barId] : null;
    return Boolean(cfg && typeof cfg === 'object' && cfg.animateChanges);
}

/** Human-readable book-name helper. This is not a campaign identity. */
export function sanitizeCampaignPrefixString(raw) {
    if (!raw) return '';
    return String(raw).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function getEffectiveRouterCampaignPrefix(chatId) {
    const settings = getSettings();
    const id = String(chatId || '');
    const override = sanitizeCampaignPrefixString(settings.routerCampaignPrefixOverride || '');
    const anchor = String(settings.routerCampaignPrefixOverrideAnchorChatId || '').trim();
    return override && anchor === id ? override : sanitizeCampaignPrefixString(id);
}

bindGetSettings(getSettings);

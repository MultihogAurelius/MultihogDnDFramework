import { PANEL_UI_DEFINITIONS } from '../../../../multihog/panel-ui-state.js';
import { buildDefaultSettings, FACTORY_SETTINGS_VERSION } from './defaults.js';
import { normalizeMapTheme, normalizeSavedMapThemePresets } from './map-themes.js';

const RETIRED_KEYS = Object.freeze([
    ...Object.keys(PANEL_UI_DEFINITIONS),
    'memoHistory', 'dungeonMapHistory', 'historyIndex', 'trackerContentMode',
    'lorebookFilter',
    'closeCount',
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

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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

function normalizeCurrentSettings(settings) {
    settings.settingsVersion = FACTORY_SETTINGS_VERSION;
    settings.mapEvolutionCompressEnabled = settings.mapEvolutionCompressEnabled !== false;
    settings.mapEvolutionCompressThreshold = clampInteger(settings.mapEvolutionCompressThreshold, 10000, 500, 100000);
    settings.mapEvolutionNarratorCommitTokens = clampInteger(settings.mapEvolutionNarratorCommitTokens, 2000, 200, 20000);

    const tickScope = String(settings.mapEvolutionTickScope || '').trim().toLowerCase();
    settings.mapEvolutionTickScope = ['active', 'count', 'all', 'selected'].includes(tickScope) ? tickScope : 'all';
    settings.mapEvolutionTickCount = clampInteger(settings.mapEvolutionTickCount, 2, 0, 50);
    settings.mapEvolutionTickRandomize = settings.mapEvolutionTickRandomize !== false;
    if (!Array.isArray(settings.mapEvolutionSelectedSiteIds)) settings.mapEvolutionSelectedSiteIds = [];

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


/** Prepare a new authoritative view at a load boundary, never as a side effect of reading. */
export function hydrateRuntimeView(settings) {
    fillMissing(settings, buildDefaultSettings());
    for (const key of RETIRED_KEYS) delete settings[key];
    normalizeCurrentSettings(settings);
    return settings;
}

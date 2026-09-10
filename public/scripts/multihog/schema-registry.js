/**
 * First-party Multihog state authority registry.
 *
 * This module deliberately has no browser or Node dependencies so the server,
 * browser store, migrations, and exhaustiveness tests all consume one mapping.
 */

export const MULTIHOG_COMPONENTS = Object.freeze({
    GLOBAL_CONFIG: 'global-config',
    CAMPAIGN_CONFIG: 'campaign-config',
    TRACKER: 'tracker',
    SCHEDULER: 'scheduler',
    MAP: 'map',
    VISUAL: 'visual',
    COMPANION: 'companion',
});

export const LORE_SCOPE_STATE_KEYS = Object.freeze([
    'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys',
    'campaignBooks', 'routerLog',
]);

export const BROWSER_UI_STATE_KEYS = Object.freeze([
    'trackerCollapsed', 'agentCollapsed', 'agentKeysCollapsed', 'renderedViewActive',
    'agentSettingsOpen', 'agentModulesOpen', 'agentConsoleOpen', 'agentTerminalTab',
    'agentMapEvolutionOpen', 'agentWorldOpen', 'trackerContentMode',
]);

/** Fields whose authority is a bounded normalized history table, not a component payload. */
export const NORMALIZED_HISTORY_STATE_KEYS = Object.freeze(['memoHistory', 'dungeonMapHistory']);

const COMPONENT_KEYS = Object.freeze({
    [MULTIHOG_COMPONENTS.TRACKER]: Object.freeze([
        'currentMemo', 'combatDefeatedUi', 'lastDelta', 'quests', 'historyIndex',
        'playerCharacter', 'npcRelationshipMax', 'npcRelationshipValues', 'npcRelationshipLog',
    ]),
    [MULTIHOG_COMPONENTS.SCHEDULER]: Object.freeze([
        'routerLastRunChatLength', 'routerLastRunAt', 'mapUpdaterLastRunChatLength',
        'mapUpdaterLastRunAt', 'mapEvolutionLastFiredBySite', 'mapEvolutionTickScope',
        'mapEvolutionTickCount', 'mapEvolutionTickRandomize', 'mapEvolutionIntervalHoursBySite',
        'worldProgressionLocationLastAdvanced', 'worldProgressionLastFiredAtMinutes',
        'worldProgressionLastFiredPeriodLabel', 'use24hTime', 'useDdMmYyFormat',
        'initialDate', 'initialTime',
    ]),
    [MULTIHOG_COMPONENTS.MAP]: Object.freeze([
        'dungeonReality', 'dungeonMapRevealAll', 'mapUpdaterLastSiteRoot',
        'mapUpdaterPendingExitRoot', 'mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite',
        'mapEvolutionLastSiteRoot', 'mapEvolutionPendingExitRoot', 'mapEvolutionSelectedRoots',
        'mapEvolutionWorldReportLookback', 'mapEvolutionWorldReportApplications',
        'worldProgressionSkeletonFactions', 'worldProgressionSkeletonLocations',
        'worldProgressionSkeletonConflicts', 'worldProgressionSkeletonAtmosphereSummary',
        'worldProgressionSkeletonAtmosphereLookback', 'worldProgressionSkeletonUseExisting',
        'worldProgressionSkeletonUseLorebooks', 'worldProgressionSkeletonLorebookFilter',
        'worldProgressionSkeletonLorebookOnly', 'worldProgressionConsolidateEnabled',
        'worldProgressionConsolidateInterval', 'worldProgressionExclusionList',
    ]),
    [MULTIHOG_COMPONENTS.VISUAL]: Object.freeze([
        'customPortraits', 'customLocationImages', 'lastImmersionSceneArtPath',
        'lastImmersionSceneArtChatLen',
    ]),
    [MULTIHOG_COMPONENTS.COMPANION]: Object.freeze(['adventureCompanion']),
    [MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG]: Object.freeze([
        'syspromptSectionOrder', 'syspromptModules', 'cyoaConfig', 'narrativePacing',
        'npcRelationshipBars', 'rngEnabled', 'diceFunctionTool', 'diceD100Mode',
        'rngToolD20', 'rngToolD100', 'rngQueueD20', 'rngQueueD100',
        'systemPromptTemplate', 'userPromptSuffix', 'modules', 'blockOrder', 'stockPrompts',
        'modulePageSizes', 'routerCampaignPrefix', 'routerLookback',
        'pcCharacterBlockSeeded', 'routerDirectPrompt', 'routerDirectLookback',
        'stateTrackerDirectPrompt', 'mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback',
        'mapUpdaterDirectPromptOpen', 'mapEvolutionDirectPrompt', 'mapEvolutionDirectLookback',
        'mapArchitectDirectPrompt', 'mapArchitectDirectLookback', 'routerDefaultPosition',
        'routerDefaultDepth', 'routerDefaultOrder', 'routerDefaultRole', 'loreInjectionPosition',
        'loreInjectionDepth', 'loreInjectionRole', 'worldProgressionLookback',
        'worldProgressionHistoryLookback', 'worldProgressionInjectionPosition',
        'worldProgressionInjectionDepth', 'worldProgressionInjectionRole',
        'worldProgressionLocationsPerReport', 'worldProgressionLocationRandomize',
        'setup', 'lorebookScopeId',
    ]),
});

const KEY_AUTHORITIES = new Map();
for (const [component, keys] of Object.entries(COMPONENT_KEYS)) {
    for (const key of keys) {
        if (KEY_AUTHORITIES.has(key)) throw new Error(`Duplicate Multihog state authority for ${key}.`);
        KEY_AUTHORITIES.set(key, component);
    }
}

export const CAMPAIGN_STATE_KEYS = Object.freeze([
    ...KEY_AUTHORITIES.keys(),
    ...NORMALIZED_HISTORY_STATE_KEYS,
]);

export function campaignComponentForKey(key) {
    return KEY_AUTHORITIES.get(String(key || '')) || null;
}

export function componentKeys(component) {
    return COMPONENT_KEYS[component] || Object.freeze([]);
}

export function splitCampaignComponents(value = {}) {
    const components = Object.fromEntries(Object.values(MULTIHOG_COMPONENTS)
        .filter(component => component !== MULTIHOG_COMPONENTS.GLOBAL_CONFIG)
        .map(component => [component, {}]));
    for (const [key, item] of Object.entries(value || {})) {
        if (LORE_SCOPE_STATE_KEYS.includes(key) || BROWSER_UI_STATE_KEYS.includes(key)
            || NORMALIZED_HISTORY_STATE_KEYS.includes(key)) continue;
        const component = campaignComponentForKey(key) || MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG;
        components[component][key] = item;
    }
    return components;
}

export function mergeCampaignComponents(components = {}) {
    const merged = {};
    for (const component of Object.values(MULTIHOG_COMPONENTS)) {
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG) continue;
        Object.assign(merged, components[component]?.value || components[component] || {});
    }
    return merged;
}

export function assertCampaignRegistryExhaustive(keys) {
    const unknown = [...new Set(keys)].filter(key => !campaignComponentForKey(key)
        && !LORE_SCOPE_STATE_KEYS.includes(key) && !BROWSER_UI_STATE_KEYS.includes(key)
        && !NORMALIZED_HISTORY_STATE_KEYS.includes(key));
    if (unknown.length) throw new Error(`Unassigned Multihog campaign fields: ${unknown.join(', ')}`);
    return true;
}

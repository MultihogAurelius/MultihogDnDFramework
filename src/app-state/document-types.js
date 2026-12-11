export const DOCUMENT_TYPES = Object.freeze({
    NATIVE_SETTINGS: 'native-settings',
    SCENARIO_LIBRARY: 'scenario-library',
    MULTIHOG_GLOBAL: 'multihog-global',
    MULTIHOG_CAMPAIGN: 'multihog-campaign',
});

export const SINGLETON_DOCUMENT_KEY = 'current';

// The live projection written by the legacy Multihog saveChatState(). These
// fields move out of the global document and into the owning campaign.
export const MULTIHOG_CAMPAIGN_PROJECTION_KEYS = Object.freeze([
    'currentMemo', 'combatDefeatedUi', 'memoPersistedAt', 'memoPersistedBy', 'memoHistory',
    'dungeonMapHistory', 'lastDelta', 'customPortraits', 'customLocationImages', 'modules',
    'blockOrder', 'stockPrompts', 'quests', 'historyIndex', 'activeRouterKeys', 'activeWorldKeys',
    'keywordActivatedKeys', 'routerLog', 'routerCampaignPrefix', 'routerLookback',
    'routerLastRunChatLength', 'routerLastRunAt', 'routerCompletedPasses', 'mapUpdaterLastRunChatLength', 'mapUpdaterLastRunAt',
    'mapUpdaterLastSiteRoot', 'mapUpdaterPendingExitRoot', 'mapEvolutionLastFiredBySite',
    'mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite', 'dungeonMapRevealAll',
    'mapEvolutionLastSiteId', 'mapEvolutionTickScope',
    'mapEvolutionTickCount', 'mapEvolutionTickRandomize', 'mapEvolutionSelectedSiteIds',
    'mapEvolutionIntervalHoursBySite', 'mapEvolutionWorldReportLookback',
    'mapEvolutionWorldReportApplications', 'routerDirectPrompt',
    'routerDirectLookback', 'stateTrackerDirectPrompt', 'mapUpdaterDirectPrompt',
    'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen', 'mapEvolutionDirectPrompt',
    'mapEvolutionDirectLookback', 'mapArchitectDirectPrompt', 'mapArchitectDirectLookback',
    'routerDefaultPosition', 'routerDefaultDepth', 'routerDefaultOrder', 'routerDefaultRole',
    'loreInjectionPosition', 'loreInjectionDepth', 'loreInjectionRole', 'worldProgressionLookback',
    'worldProgressionHistoryLookback', 'worldProgressionInjectionPosition',
    'worldProgressionInjectionDepth', 'worldProgressionInjectionRole', 'worldProgressionLocationsPerReport',
    'worldProgressionLocationRandomize', 'worldProgressionLocationLastAdvanced',
    'worldProgressionSkeletonFactions', 'worldProgressionSkeletonLocations',
    'worldProgressionSkeletonConflicts', 'worldProgressionLastFiredAtMinutes',
    'worldProgressionLastFiredPeriodLabel', 'worldProgressionSkeletonAtmosphereSummary',
    'worldProgressionSkeletonAtmosphereLookback', 'worldProgressionSkeletonUseExisting',
    'worldProgressionSkeletonUseLorebooks', 'worldProgressionSkeletonLorebookFilter',
    'worldProgressionSkeletonLorebookOnly', 'worldProgressionConsolidateEnabled',
    'worldProgressionConsolidateInterval', 'worldProgressionExclusionList', 'use24hTime',
    'useDdMmYyFormat', 'initialDate', 'initialTime', 'npcRelationshipMax',
    'npcRelationshipValues', 'npcRelationshipLog', 'lorebookScopeId', 'setup',
]);

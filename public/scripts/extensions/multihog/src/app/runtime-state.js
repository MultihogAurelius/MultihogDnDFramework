/**
 * Mutable UI/controller state shared by the entry module and extracted UI builders.
 * Keeping this in one small module lets large UI units move out without stale copies
 * of chat, history, and callback state.
 */
export const runtimeState = {
    stateModelRunning: false,
    serverAgentRunning: false,
    applyServerRunSnapshot: null,
    currentChatId: null,
    historyViewIndex: -1,
    dungeonMapHistoryOverlay: null,
    renderedViewActive: false,
    finalizeCyoaNarratorRender: () => {},
    refreshAgentManifest: async () => {},
    refreshImmersionView: async () => {},
    hasActiveDungeonMap: false,
    refreshNpcManifest: async () => {},
    updateAgentPanelDisabledRef: null,
    refreshTrackerViewRef: null,
    isLoreOrMapAgentBusyRef: null,
    resetRouterAutoTick: () => {},
    resetTrackerUi: async () => {},
    updateUiMemo: () => {},
    syncDynamicRngPrompt: async () => {},
    syncAgentImmersionUi: () => {},
    syncLocationImageDependentUi: () => {},
    refreshLorebookAgentViews: async () => {},
    renderAgentModules: () => {},
    renderAgentCustomTags: () => {},
    syncSettingsUi: () => {},
    updateSkeletonStatus: async () => {},
    syncPanelBgSettingsUi: null,
    openCyoaSettings: () => {},
    openNpcDetail: null,
    openPcDetail: null,
    openLocationDetail: null,
    parseNpcRelationship: null,
};

/**
 * Mutable UI/controller state shared by the entry module and extracted UI builders.
 * Keeping this in one small module lets large UI units move out without stale copies
 * of chat, history, and callback state.
 */
export const runtimeState = {
    refreshAgentManifest: async () => {},
    refreshImmersionView: async () => {},
    hasActiveDungeonMap: false,
    refreshNpcManifest: async () => {},
    refreshTrackerViewRef: null,
    resetTrackerUi: async () => {},
    syncAgentImmersionUi: () => {},
    syncSettingsUi: () => {},
    updateSkeletonStatus: async () => {},
    openCyoaSettings: () => {},
    openNpcDetail: null,
    openPcDetail: null,
    openLocationDetail: null,
    parseNpcRelationship: null,
};

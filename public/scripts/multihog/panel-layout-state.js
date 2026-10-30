import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** Closed, read-only initial markup input. Live controls use their component owners. */
export const PANEL_LAYOUT_FIELDS = Object.freeze(Object.fromEntries(Object.entries({
    'global-config': ['enabled', 'routerCleanupUseThreshold', 'routerCleanupTokenThreshold', 'routerCleanupEvery',
        'trackerTheme', 'routerBasicMode', 'directPromptContext', 'mapEvolutionEnabled', 'mapEvolutionIntervalHours',
        'mapEvolutionOnSiteIntervalHours', 'mapEvolutionOnSiteIntervalMinutes', 'worldProgressionEnabled',
        'worldProgressionIntervalHours', 'locationImages', 'agentImmersionMode', 'fontSize', 'agentFontSize'],
    tracker: ['currentMemo', 'lastDelta'],
    'campaign-config': ['stateTrackerDirectPrompt', 'routerDirectPrompt', 'routerDirectLookback', 'mapUpdaterDirectPrompt',
        'mapUpdaterDirectLookback', 'mapEvolutionDirectPrompt', 'mapEvolutionDirectLookback', 'mapArchitectDirectPrompt',
        'mapArchitectDirectLookback', 'worldProgressionLocationsPerReport'],
    scheduler: ['mapEvolutionTickScope', 'mapEvolutionTickCount', 'mapEvolutionTickRandomize'],
}).map(([component, fields]) => [component, Object.freeze(fields)])));

export function readPanelLayout({ identity = getChatIdentity, read = readStateComponent } = {}) {
    const { state, chatId } = identity();
    const result = { currentMemo: '', lastDelta: '' };
    for (const [component, fields] of Object.entries(PANEL_LAYOUT_FIELDS)) {
        const global = component === 'global-config';
        if (!global && (state !== 'loaded' || !chatId)) continue;
        const view = read(component, { fields, ...(global ? {} : { chatId }) });
        if (view.scopeId !== (global ? 'current' : chatId)) throw new Error('The panel layout authority is not loaded.');
        Object.assign(result, view.value);
    }
    return Object.freeze(result);
}

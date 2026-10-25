import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { isLocationMappingEnabled } from '../extensions/multihog/src/state/section-enabled.js';

function campaign(component, fields) {
    const target = getChatIdentity();
    if (target.state !== 'loaded' || !target.chatId) return {};
    const view = readStateComponent(component, { chatId: target.chatId, fields });
    if (view.scopeId !== target.chatId) throw new Error('The map panel campaign is not loaded.');
    return view.value;
}
export const readMapPanelMemo = () => campaign('tracker', ['currentMemo']).currentMemo || '';
export const readMapPanelBacklog = () => campaign('map', ['mapEvolutionBacklogBySite']).mapEvolutionBacklogBySite || {};
export const readMapPanelTheme = () => readStateComponent('global-config', { fields: ['trackerTheme'] }).value.trackerTheme || 'rt-theme-native';
export function isMapPanelMappingEnabled() {
    const target = getChatIdentity();
    if (target.state !== 'loaded' || !target.chatId) return false;
    const global = readStateComponent('global-config', { fields: ['enabled', 'customSyspromptLibrary'] }).value;
    return isLocationMappingEnabled({ ...global, ...campaign('campaign-config', ['syspromptModules']) });
}

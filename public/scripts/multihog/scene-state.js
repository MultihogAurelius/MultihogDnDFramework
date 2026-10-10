import { readVisualChatId, readVisualState } from './visual-state.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** Scene configuration is acknowledged state, not the mutable settings/editor facade. */
export function readSceneViewState() {
    const visual = readVisualState();
    const global = readStateComponent('global-config', { fields: ['enabled', 'agentImmersionMode', 'customSyspromptLibrary'] });
    const chatId = readVisualChatId();
    if (!chatId) return Object.freeze({ ...visual, ...global.value, syspromptModules: {} });
    const campaign = readStateComponent('campaign-config', { chatId, fields: ['syspromptModules'] });
    if (campaign.scopeId !== chatId) throw Object.assign(new Error('The scene campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
    return Object.freeze({ ...visual, ...global.value, ...campaign.value });
}

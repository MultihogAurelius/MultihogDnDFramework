import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { readPanelUi, setPanelUi } from './panel-ui-state.js';

/** Only the acknowledged configuration and cadence fields displayed by the panel. */
export function readAgentActivityState({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const chat = identity();
    if (chat.state !== 'loaded' || !chat.chatId) return null;
    const global = read('global-config', { fields: ['enabled', 'customSyspromptLibrary',
        'routerRunEvery', 'mapUpdaterEnabled', 'mapUpdaterRunEvery'] });
    const campaign = read('campaign-config', { chatId: chat.chatId, fields: ['syspromptModules'] });
    const scheduler = read('scheduler', { chatId: chat.chatId, fields: ['routerLastRunAt',
        'routerLastRunChatLength', 'mapUpdaterLastRunChatLength'] });
    if (campaign.scopeId !== chat.chatId || scheduler.scopeId !== chat.chatId) {
        throw Object.assign(new Error('The activity campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
    }
    return Object.freeze({ ...global.value, ...campaign.value, ...scheduler.value });
}

export function readAgentKeysCollapsed() { return readPanelUi('agentKeysCollapsed'); }
export function saveAgentKeysCollapsed(value) { setPanelUi('agentKeysCollapsed', value); }

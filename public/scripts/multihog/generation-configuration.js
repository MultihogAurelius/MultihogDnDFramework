import { AGENT_CONNECTION_BINDINGS } from '../generation-client.js';
import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

const limits = Object.freeze({ 'state-tracker': ['maxTokens', 0, 0], 'lorebook-agent': ['routerMaxTokens', 0, 0],
    'map-architect': ['mapArchitectMaxTokens', 1000, 25000], 'map-updater': ['mapUpdaterMaxTokens', 1000, 25000],
    'map-evolution': ['mapEvolutionMaxTokens', 1000, 25000], 'world-progression': ['routerMaxTokens', 0, 0] });

/** Explicit routing inputs only; no prompts, media, lore or writable state. */
export function readAgentConnection(kind, { read = readStateComponent } = {}) {
    const keys = AGENT_CONNECTION_BINDINGS[kind], limit = limits[kind];
    if (!keys || !limit) throw new TypeError('Unknown first-party agent connection.');
    const view = read('global-config', { fields: [...keys, limit[0]] });
    if (view.scopeId !== 'current') throw new Error('Agent connection authority is not loaded.');
    const value = view.value;
    return Object.freeze({ connectionSource: value[keys[0]] || 'default', connectionProfileId: value[keys[1]] || '',
        completionPresetId: value[keys[2]] || '', maxTokens: Math.max(limit[1], Number(value[limit[0]]) || limit[2]) });
}

/** Narrator combat selection and post-turn profile bindings use one captured configuration view. */
export function readGenerationConfiguration({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const target = identity();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded generation campaign is required.');
    const global = read('global-config', { fields: [...new Set(Object.values(AGENT_CONNECTION_BINDINGS).flat()),
        'enabled', 'paused', 'combatProfileAutoSwitch', 'combatConnectionProfileId', 'combatCompletionPresetId'] });
    const tracker = read('tracker', { chatId: target.chatId, fields: ['currentMemo'] });
    if (global.scopeId !== 'current' || tracker.scopeId !== target.chatId) throw new Error('The generation configuration scope changed.');
    return Object.freeze({ ...global.value, currentMemo: tracker.value.currentMemo || '' });
}

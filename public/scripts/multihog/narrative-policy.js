import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** Only the acknowledged inputs needed by manual dice commands. */
export function readDicePolicy({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const global = read('global-config', { fields: ['legacyDiceNaming'] });
    const target = identity();
    if (target.state !== 'loaded' || !target.chatId) {
        return Object.freeze({ legacyDiceNaming: !!global.value.legacyDiceNaming, diceD100Mode: false });
    }
    const campaign = read('campaign-config', { chatId: target.chatId, fields: ['diceD100Mode'] });
    if (campaign.scopeId !== target.chatId) throw new Error('The dice campaign is not loaded.');
    return Object.freeze({ legacyDiceNaming: !!global.value.legacyDiceNaming, diceD100Mode: !!campaign.value.diceD100Mode });
}

/** Manual Lorebook commands capture policy without acquiring a writable settings facade. */
export function readLoreCommandPolicy({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const global = read('global-config', { fields: ['enabled', 'routerEnabled'] });
    const target = identity();
    if (target.state !== 'loaded' || !target.chatId) {
        return Object.freeze({ enabled: false, routerEnabled: false, routerDirectLookback: 10 });
    }
    const campaign = read('campaign-config', { chatId: target.chatId, fields: ['routerDirectLookback'] });
    if (campaign.scopeId !== target.chatId) throw new Error('The Lorebook command campaign is not loaded.');
    return Object.freeze({ enabled: !!global.value.enabled, routerEnabled: !!global.value.routerEnabled,
        routerDirectLookback: campaign.value.routerDirectLookback ?? 10 });
}

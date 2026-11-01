import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { readVisualState } from './visual-state.js';
import { DEFAULT_NPC_SECTIONS, DEFAULT_PC_SECTIONS } from '../extensions/multihog/src/state/schema-sections.js';

export function readCardSections(isPc, { read = readStateComponent } = {}) {
    const field = isPc ? 'pcCoreSections' : 'npcCoreSections';
    return read('global-config', { fields: [field] }).value[field] || (isPc ? DEFAULT_PC_SECTIONS : DEFAULT_NPC_SECTIONS);
}

/** Rendering inputs only: no prompts, map payloads, scheduler state or writable settings object. */
export function readCampaignRecordsView({ read = readStateComponent, identity = getChatIdentity, visual = readVisualState } = {}) {
    return Object.freeze({ ...visual(), ...readNpcRelationshipView({ read, identity }) });
}

export function readNpcRelationshipView({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const configuration = read('global-config', { fields: ['npcPortraits', 'locationImages', 'npcRelationshipMaxDefault'] }).value;
    const target = identity();
    if (target.state !== 'loaded' || !target.chatId) return Object.freeze({ ...configuration, npcRelationshipBars: false,
        npcRelationshipValues: Object.freeze({}), npcRelationshipLog: Object.freeze({}), routerCampaignPrefix: '' });
    const tracker = read('tracker', { chatId: target.chatId, fields: ['npcRelationshipMax', 'npcRelationshipValues', 'npcRelationshipLog'] });
    const campaign = read('campaign-config', { chatId: target.chatId, fields: ['npcRelationshipBars', 'routerCampaignPrefix'] });
    if ([tracker, campaign].some(view => view.scopeId !== target.chatId)) throw new Error('The Campaign Records scope changed.');
    return Object.freeze({ ...configuration, ...tracker.value, ...campaign.value });
}

/** Compact-ID relationship values are readable independently of manifest rendering. */
export function readNpcRelationship(entryId, options = {}) {
    const relationship = readNpcRelationshipView(options).npcRelationshipValues?.[entryId];
    return Object.freeze({ friendship: relationship?.friendship ?? 0, affection: relationship?.affection ?? 0 });
}

export function readLocationMappingPreferences({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const global = read('global-config', { fields: ['enabled', 'customSyspromptLibrary'] }).value, target = identity();
    if (target.state !== 'loaded' || !target.chatId) return Object.freeze({ ...global, enabled: false, syspromptModules: {} });
    const campaign = read('campaign-config', { chatId: target.chatId, fields: ['syspromptModules'] });
    if (campaign.scopeId !== target.chatId) throw new Error('The mapping campaign changed.');
    return Object.freeze({ ...global, ...campaign.value });
}

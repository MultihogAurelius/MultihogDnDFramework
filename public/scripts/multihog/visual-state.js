import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

export const VISUAL_CONFIGURATION_FIELDS = Object.freeze([
    'hideImageGenToasts', 'enablePortraits', 'npcPortraits', 'locationImages',
    'pollinationsModel', 'portraitGeneratorSource', 'portraitSkipPromptDialog',
    'portraitAutoGenerateEnemies', 'portraitAutoGenerateLocations', 'portraitAutoGenerateNpcs',
    'portraitAutoGenerateParty', 'portraitAutoGeneratePlayer', 'portraitAutoGenerateSceneView',
    'portraitRegenerateVisitedLocations', 'portraitAutoApplyLocationBackground',
]);

export function readVisualChatId() {
    const identity = getChatIdentity();
    return identity.state === 'loaded' ? identity.chatId : null;
}

/** Detached acknowledged reads; neither pending editors nor legacy settings are inputs. */
export function readVisualState() {
    const configuration = readStateComponent('global-config', { fields: VISUAL_CONFIGURATION_FIELDS }).value;
    const chatId = readVisualChatId();
    if (!chatId) return Object.freeze({ ...configuration, currentMemo: '', playerCharacter: null, memoActorBindings: Object.freeze({}),
        customPortraits: Object.freeze({}), customLocationImages: Object.freeze({}),
        visualReferencesByEntryId: Object.freeze({}), visualReferencesByActorId: Object.freeze({}), visualReferencesBySubjectId: Object.freeze({}) });
    const tracker = readStateComponent('tracker', { chatId, fields: ['currentMemo', 'playerCharacter', 'memoActorBindings'] });
    const visual = readStateComponent('visual', { chatId, fields: ['customPortraits', 'customLocationImages',
        'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId'] });
    if (tracker.scopeId !== chatId || visual.scopeId !== chatId) {
        throw Object.assign(new Error('The visual campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
    }
    return Object.freeze({ ...configuration, ...tracker.value, ...visual.value });
}

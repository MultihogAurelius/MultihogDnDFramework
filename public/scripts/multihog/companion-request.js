import { generateUuid } from './uuid.js';
import { getRequestHeaders } from '../../script.js';
import { getChatIdentity } from '../chat-state-client.js';
import { AGENT_CONNECTION_BINDINGS } from '../generation-client.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { readStateComponent, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { isCombatMemoActive } from './combat-state.js';

const companionFields = ['adventureCompanionConnectionSource', 'adventureCompanionConnectionProfileId',
    'adventureCompanionCompletionPresetId', 'adventureCompanionMaxTokens'];
const combatFields = ['enabled', 'paused', 'combatProfileAutoSwitch', 'combatConnectionProfileId', 'combatCompletionPresetId'];
const fields = [...new Set([...companionFields, ...combatFields, ...Object.values(AGENT_CONNECTION_BINDINGS).flat()])];

const MAX_HISTORY_MESSAGES = 100;
const MAX_HISTORY_BYTES = 512 * 1024;

function boundHistory(history) {
    const result = (Array.isArray(history) ? history : [])
        .filter(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .slice(-MAX_HISTORY_MESSAGES)
        .map(message => ({ role: message.role, content: message.content }));
    const encoder = new TextEncoder();
    while (result.length && encoder.encode(JSON.stringify(result)).byteLength > MAX_HISTORY_BYTES) result.shift();
    return result;
}

/** Capture references/revisions only; the server builds prompts, history and action context. */
export async function captureCompanionRequest(text, { identity = getChatIdentity, read = readStateComponent,
    flush = flushStateSaves, resolveProfile = resolveNativeUtilityProfile,
    getHeaders = getRequestHeaders, history = [] } = {}) {
    await flush();
    const current = identity();
    const chat = { state: current.state, chatId: current.chatId, revision: current.revision };
    if (chat.state === 'unloaded' && !chat.chatId) {
        const global = read('global-config', { fields: companionFields });
        const settings = global.value;
        const headers = getHeaders();
        const own = await resolveProfile({ headers, profileKey: 'companion',
            settings: { connectionSource: settings[companionFields[0]] || 'default', connectionProfileId: settings[companionFields[1]] || '',
                completionPresetId: settings[companionFields[2]] || '', ...(settings.adventureCompanionMaxTokens ? { maxTokens: settings.adventureCompanionMaxTokens } : {}) } });
        const now = identity();
        if (now.state !== 'unloaded' || now.chatId !== chat.chatId
            || read('global-config', { fields: [] }).revision !== global.revision) {
            throw Object.assign(new Error('Companion context changed before submission. Reload before continuing.'), { code: 'REVISION_CONFLICT' });
        }
        return { callerId: 'companion-turn', purpose: 'Adventure Companion', scope: 'global',
            expectedGlobalRevision: global.revision, profileId: own.id, expectedProfileRevision: own.revision,
            mutationId: generateUuid(), intent: { kind: 'companion-turn', text, history: boundHistory(history) } };
    }
    if (chat.state !== 'loaded') throw new Error('A loaded or unloaded chat state is required for Companion.');
    const global = read('global-config', { fields });
    const campaign = read('campaign-config', { fields: [] });
    const tracker = read('tracker', { fields: ['currentMemo'] });
    const companion = read('companion', { fields: [] });
    const settings = global.value;
    const headers = getHeaders();
    const profileFor = (keys, key, maxTokens) => resolveProfile({ headers, profileKey: key,
        settings: { connectionSource: settings[keys[0]] || 'default', connectionProfileId: settings[keys[1]] || '',
            completionPresetId: settings[keys[2]] || '', ...(maxTokens ? { maxTokens } : {}) } });
    const own = await profileFor(companionFields, 'companion', settings.adventureCompanionMaxTokens);
    const combat = settings.enabled && !settings.paused && settings.combatProfileAutoSwitch && isCombatMemoActive(tracker.value.currentMemo);
    const narrator = await resolveProfile({ headers, profileKey: 'companion-narrator', settings: combat
        ? { connectionSource: 'profile', connectionProfileId: settings.combatConnectionProfileId, completionPresetId: settings.combatCompletionPresetId }
        : { connectionSource: 'default' } });
    const profiles = { narrator: { id: narrator.id, revision: narrator.revision } };
    for (const [kind, keys] of Object.entries(AGENT_CONNECTION_BINDINGS)) {
        const profile = (!settings[keys[0]] || settings[keys[0]] === 'default') && !settings[keys[2]]
            ? narrator : await profileFor(keys, 'companion-' + kind);
        profiles[kind] = { id: profile.id, revision: profile.revision };
    }
    const now = identity();
    if (now.chatId !== chat.chatId || now.revision !== chat.revision || now.state !== 'loaded'
        || [['global-config', global], ['campaign-config', campaign], ['tracker', tracker], ['companion', companion]]
            .some(([component, captured]) => read(component, { fields: [] }).revision !== captured.revision)) {
        throw Object.assign(new Error('Companion context changed before submission. Reload before continuing.'), { code: 'REVISION_CONFLICT' });
    }
    return { callerId: 'companion-turn', purpose: 'Adventure Companion', scope: 'campaign', chatId: chat.chatId,
        expectedChatRevision: chat.revision, expectedGlobalRevision: global.revision, expectedCampaignRevision: campaign.revision,
        expectedTrackerRevision: tracker.revision, expectedCompanionRevision: companion.revision,
        profileId: own.id, expectedProfileRevision: own.revision, mutationId: generateUuid(),
        intent: { kind: 'companion-turn', text, profiles } };
}

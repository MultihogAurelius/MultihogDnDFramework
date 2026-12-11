import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getChatIdentity } from '../chat-state-client.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { getRequestHeaders } from '../../script.js';
import { getCharacterCreationConnectionSettings } from '../extensions/multihog/character-creation-connection.js';
import { runUtilityGeneration } from './utility-generation-client.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';

const fields = ['characterCreationConnectionSource', 'characterCreationConnectionProfileId', 'characterCreationCompletionPresetId', 'maxTokens', 'debugMode'];

export async function generateCharacterBiography({ kind, name, wordCount, hints = '', preferCharacterBlock = false, lookback, externalKey }) {
    if (!['persona-biography', 'pc-import-minimal', 'pc-import-full'].includes(kind)) throw new TypeError('Unknown biography request.');
    const context = captureUtilityEditorContext({ globalFields: fields, tracker: true });
    if (!context.chat) throw new Error('Load a campaign before generating a Player Card.');
    const headers = getRequestHeaders();
    const count = wordCount === 'same' ? 'same' : Number(wordCount);
    let intent;
    if (kind === 'persona-biography') {
        intent = { kind, name: name || 'My Character', wordCount: count, hints, preferCharacterBlock,
            ...(lookback > 0 ? { lookback } : {}) };
    } else {
        const identity = getChatIdentity();
        const response = await multihogFetch('/api/generation/character/reference', { method: 'POST', headers,
            body: JSON.stringify({ chatId: context.chat.chatId, expectedRevision: context.chat.revision,
                loadToken: identity.loadToken, mutationId: generateUuid(), externalKey }) });
        const card = await response.json();
        if (!response.ok) throw Object.assign(new Error(card.error || 'The selected native card is unavailable.'), { code: card.code });
        assertUtilityEditorContext(context);
        intent = { kind, ownerId: card.id, cardChecksum: card.checksum, wordCount: count };
    }
    const callerId = kind === 'persona-biography' ? 'character-creator-persona-bio'
        : kind === 'pc-import-minimal' ? 'character-creator-pc-import-minimal' : 'character-creator-pc-import-full';
    const profile = await resolveNativeUtilityProfile({ settings: getCharacterCreationConnectionSettings(context.globalView.value), headers, profileKey: callerId });
    assertUtilityEditorContext(context);
    const run = await runUtilityGeneration({ callerId, purpose: 'Character Biography', scope: 'campaign',
        chatId: context.chat.chatId, expectedChatRevision: context.chat.revision,
        expectedGlobalRevision: context.globalView.revision, expectedCampaignRevision: context.campaignView.revision,
        expectedTrackerRevision: context.trackerView.revision, profileId: profile.id, expectedProfileRevision: profile.revision, intent, headers });
    assertUtilityEditorContext(context);
    if (typeof run.output?.bio !== 'string' || !run.output.bio.trim()) throw new Error('The server returned no validated Player Card.');
    return run.output.bio;
}

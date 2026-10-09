import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { resolveUtilityGenerationProfile } from '../generation-client.js';
import { runUtilityGeneration } from './utility-generation-client.js';
import { getRequestHeaders } from '../../script.js';
import { getChatViewSignal } from '../chat-state-client.js';

const fields = ['routerConnectionSource', 'routerConnectionProfileId', 'routerCompletionPresetId', 'routerMaxTokens', 'debugMode'];
const conflict = () => Object.assign(new Error('The Player Card changed. Reopen it before editing.'), { code: 'REVISION_CONFLICT' });

/** One revision-bound Player Card document; callers never mutate a live settings object. */
export function createPlayerCardEditor() {
    const signal = getChatViewSignal();
    let view = readStateComponent('tracker', { fields: ['playerCharacter'] });
    const assertCurrent = () => {
        const current = readStateComponent('tracker', { fields: [] });
        if (signal.aborted || current.scopeId !== view.scopeId || current.revision !== view.revision) throw conflict();
    };
    return {
        get card() { return view.value.playerCharacter; },
        assertCurrent,
        async saveBio(bio) {
            assertCurrent();
            if (typeof bio !== 'string' || bio.length > 64_000) throw new TypeError('Player Card text exceeds its editing limit.');
            const card = view.value.playerCharacter;
            if (!card) throw conflict();
            view = await commitCampaignValues({ playerCharacter: { ...card, bio } }, { chatId: view.scopeId, component: 'tracker', expectedRevision: view.revision });
            return view.value.playerCharacter;
        },
        async unlink() {
            assertCurrent();
            view = await commitCampaignValues({ playerCharacter: undefined }, { chatId: view.scopeId, component: 'tracker', expectedRevision: view.revision });
        },
        async generate(instructions) {
            assertCurrent();
            const context = captureUtilityEditorContext({ globalFields: fields, tracker: true });
            if (!context.chat || context.chat.chatId !== view.scopeId || context.trackerView.revision !== view.revision) throw conflict();
            const settings = context.globalView.value;
            const headers = getRequestHeaders();
            const profile = await resolveUtilityGenerationProfile({ settings: {
                connectionSource: settings.routerConnectionSource ?? 'default', connectionProfileId: settings.routerConnectionProfileId || '',
                completionPresetId: settings.routerCompletionPresetId || '', maxTokens: settings.routerMaxTokens || 0, debugMode: settings.debugMode,
            }, headers, profileKey: 'panel-pc-ai-edit' });
            assertUtilityEditorContext(context);
            const run = await runUtilityGeneration({ callerId: 'panel-pc-ai-edit', purpose: 'Player Card Editor', scope: 'campaign',
                chatId: context.chat.chatId, expectedChatRevision: context.chat.revision, expectedGlobalRevision: context.globalView.revision,
                expectedCampaignRevision: context.campaignView.revision, expectedTrackerRevision: context.trackerView.revision,
                profileId: profile.id, expectedProfileRevision: profile.revision, intent: { kind: 'player-card-edit', instructions }, headers });
            assertUtilityEditorContext(context);
            assertCurrent();
            if (typeof run.output?.bio !== 'string' || !run.output.bio.trim()) throw new Error('The server returned no validated Player Card edit.');
            return run.output.bio;
        },
    };
}

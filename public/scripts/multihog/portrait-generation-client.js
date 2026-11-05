import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { getRequestHeaders } from '../../script.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { resolveImageSubjectContext } from './visual-subject-client.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { runUtilityGeneration } from './utility-generation-client.js';

const conflict = () => Object.assign(new Error('The portrait editor context changed. Start again from its original campaign.'), { code: 'REVISION_CONFLICT' });

/** Preview only: server-owned sources and output validation, no browser prompt/body assembly. */
export async function generateVisualPrompt(mode, label, imageContext) {
    if (!['character', 'npc', 'location'].includes(mode)) throw new TypeError('Unknown visual prompt mode.');
    const identity = getChatIdentity();
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId || (imageContext && (imageContext.chatId !== identity.chatId
        || imageContext.expectedChatRevision !== identity.revision))) throw conflict();
    const context = captureUtilityEditorContext({ tracker: true, globalFields: [
        'portraitConnectionSource', 'portraitConnectionProfileId', 'portraitCompletionPresetId', 'maxTokens', 'debugMode',
    ] });
    const target = imageContext?.target?.subjectId ? imageContext : await resolveImageSubjectContext({ kind: mode, label });
    const assertCurrent = () => {
        if (signal.aborted) throw conflict();
        assertUtilityEditorContext(context);
        const visual = readStateComponent('visual', { fields: [] });
        if (target.chatId !== identity.chatId || target.expectedChatRevision !== identity.revision
            || visual.scopeId !== identity.chatId || visual.revision !== target.expectedVisualRevision) throw conflict();
    };
    assertCurrent();
    const settings = context.globalView.value;
    const headers = getRequestHeaders();
    const profile = await resolveNativeUtilityProfile({ settings: {
        connectionSource: settings.portraitConnectionSource ?? 'default', connectionProfileId: settings.portraitConnectionProfileId || '',
        completionPresetId: settings.portraitCompletionPresetId || '', maxTokens: settings.maxTokens, debugMode: settings.debugMode,
    }, headers, profileKey: 'portrait-subject' });
    assertCurrent();
    const run = await runUtilityGeneration({ callerId: 'portrait-subject', purpose: 'Visual Prompt', scope: 'campaign',
        chatId: identity.chatId, expectedChatRevision: identity.revision, expectedGlobalRevision: context.globalView.revision,
        expectedCampaignRevision: context.campaignView.revision, expectedTrackerRevision: context.trackerView.revision,
        expectedVisualRevision: target.expectedVisualRevision, profileId: profile.id, expectedProfileRevision: profile.revision,
        intent: { kind: 'visual-prompt', mode, subjectId: target.target.subjectId, subjectChecksum: target.target.subjectChecksum }, headers });
    assertCurrent();
    if (typeof run.output?.prompt !== 'string' || !run.output.prompt.trim()) throw new Error('The server returned no validated image prompt.');
    return run.output.prompt;
}

import { foregroundInstruction } from './foreground-instruction.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { runUtilityGeneration } from './utility-generation-client.js';

/** A server-owned suggestion is applied only to the exact composer context that requested it. */
export async function generateImpersonation({ prefix, options = {}, resolveProfile, headers, signal,
    capture = () => captureUtilityEditorContext({ globalFields: [] }), assertContext = assertUtilityEditorContext,
    run = runUtilityGeneration }) {
    const instruction = foregroundInstruction(options);
    const context = capture();
    if (!context.chat) throw Object.assign(new Error('Load a chat before impersonating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    const profile = await resolveProfile();
    signal?.throwIfAborted();
    assertContext(context);
    const result = await run({ callerId: 'native-impersonation', purpose: 'Player Message Draft', scope: 'campaign',
        chatId: context.chat.chatId, expectedChatRevision: context.chat.revision,
        expectedGlobalRevision: context.globalView.revision, expectedCampaignRevision: context.campaignView.revision,
        profileId: profile.id, expectedProfileRevision: profile.revision, intent: { kind: 'chat-impersonation', prefix, ...(instruction ? { instruction } : {}) }, headers, signal });
    signal?.throwIfAborted();
    assertContext(context);
    const content = result.output?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('The server returned no player-message draft.');
    return content;
}

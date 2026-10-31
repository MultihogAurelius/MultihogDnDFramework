import { getChatViewSignal } from '../chat-state-client.js';
import { getRequestHeaders } from '../../script.js';
import { flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { resolveUtilityGenerationProfile } from '../generation-client.js';
import { runUtilityGeneration } from './utility-generation-client.js';

/** Wizard jobs produce reviewed previews, never automatic configuration writes. */
export async function generateGameSystemPreview(intent, { context: capturedContext } = {}) {
    const signal = getChatViewSignal();
    if (capturedContext) assertUtilityEditorContext(capturedContext);
    await flushStateSaves();
    const routing = captureUtilityEditorContext({ tracker: true, globalFields: [
        'gameSystemWizardConnectionSource', 'gameSystemWizardConnectionProfileId', 'gameSystemWizardCompletionPresetId', 'maxTokens', 'debugMode',
    ] });
    const context = capturedContext ? { ...capturedContext, globalView: { ...capturedContext.globalView, value: routing.globalView.value },
        trackerView: routing.trackerView } : routing;
    const assertCurrent = () => {
        if (signal.aborted) throw Object.assign(new Error('The Wizard context changed. Reopen it before generating or applying a preview.'), { code: 'REVISION_CONFLICT' });
        assertUtilityEditorContext(context);
    };
    assertCurrent();
    const settings = context.globalView.value, headers = getRequestHeaders();
    const profile = await resolveUtilityGenerationProfile({ settings: {
        connectionSource: settings.gameSystemWizardConnectionSource || 'default', connectionProfileId: settings.gameSystemWizardConnectionProfileId || '',
        completionPresetId: settings.gameSystemWizardCompletionPresetId || '', maxTokens: settings.maxTokens, debugMode: settings.debugMode,
    }, headers, profileKey: 'game-system-preview' });
    assertCurrent();
    const run = await runUtilityGeneration({ callerId: 'game-system-preview', purpose: 'Game Systems Wizard',
        scope: context.chat ? 'campaign' : 'global', chatId: context.chat?.chatId, expectedChatRevision: context.chat?.revision,
        expectedGlobalRevision: context.globalView.revision, expectedCampaignRevision: context.campaignView?.revision,
        expectedTrackerRevision: context.trackerView?.revision, profileId: profile.id, expectedProfileRevision: profile.revision, intent, headers });
    assertCurrent();
    if (!run.output?.gameSystem || typeof run.output.gameSystem !== 'object') throw new Error('The server returned no validated Wizard preview.');
    return run.output.gameSystem;
}

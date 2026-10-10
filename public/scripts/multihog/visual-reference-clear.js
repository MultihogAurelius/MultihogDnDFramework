import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, clearVisualReferenceValues } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** A clear targets one inspected campaign and never carries a browser-owned map. */
export async function clearCampaignVisualReferences() {
    const identity = { ...getChatIdentity() };
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw new Error('Load a campaign before clearing its images.');
    const view = readStateComponent('visual', { fields: [] });
    const assertCurrent = () => {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId
            || current.revision !== identity.revision || view.scopeId !== identity.chatId) {
            throw Object.assign(new Error('The image clear belongs to its original loaded campaign.'), { code: 'REVISION_CONFLICT' });
        }
    };
    assertCurrent();
    const result = await clearVisualReferenceValues({ chatId: identity.chatId,
        expectedChatRevision: identity.revision, expectedVisualRevision: view.revision }, ['customPortraits', 'customLocationImages']);
    assertCurrent();
    return result;
}

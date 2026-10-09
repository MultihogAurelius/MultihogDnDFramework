import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';

const fields = ['customFields', 'connectionSource', 'connectionProfileId', 'completionPresetId', 'maxTokens'];
const conflict = () => Object.assign(new Error('The editor context changed. Reopen it before applying the AI revision.'), { code: 'REVISION_CONFLICT' });

export function captureUtilityEditorContext({ read = readStateComponent, identity = getChatIdentity, globalFields = fields, tracker = false } = {}) {
    const globalView = read('global-config', { fields: globalFields });
    const chat = identity();
    const campaignView = chat.state === 'loaded' && chat.chatId
        ? read('campaign-config', { fields: [] }) : null;
    if (campaignView && campaignView.scopeId !== chat.chatId) throw conflict();
    return { globalView, campaignView, chat: campaignView ? { chatId: chat.chatId, revision: chat.revision } : null,
        ...(tracker && campaignView ? { trackerView: read('tracker', { fields: [] }) } : {}) };
}

export function assertUtilityEditorContext(captured, { read = readStateComponent, identity = getChatIdentity } = {}) {
    if (read('global-config', { fields: [] }).revision !== captured.globalView.revision) throw conflict();
    const chat = identity();
    if (captured.chat) {
        if (chat.state !== 'loaded' || chat.chatId !== captured.chat.chatId || chat.revision !== captured.chat.revision) throw conflict();
        const campaign = read('campaign-config', { fields: [] });
        if (campaign.scopeId !== captured.chat.chatId || campaign.revision !== captured.campaignView.revision) throw conflict();
        if (captured.trackerView) {
            const tracker = read('tracker', { fields: [] });
            if (tracker.scopeId !== captured.chat.chatId || tracker.revision !== captured.trackerView.revision) throw conflict();
        }
    } else if (chat.state === 'loaded' && chat.chatId) throw conflict();
}

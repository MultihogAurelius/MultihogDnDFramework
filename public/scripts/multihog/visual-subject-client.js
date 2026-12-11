import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getRequestHeaders } from '../../script.js';

const conflict = () => Object.assign(new Error('The image source changed. Start generation again from its current campaign.'), { code: 'REVISION_CONFLICT' });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Capture before the first await. Names resolve once; the queued image targets only a UUID. */
export async function resolveImageSubjectContext(selector) {
    const identity = { ...getChatIdentity() };
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId || !identity.loadToken) throw conflict();
    const global = readStateComponent('global-config', { fields: ['pollinationsModel', 'portraitGeneratorSource'] });
    const campaign = readStateComponent('campaign-config', { fields: [] });
    const tracker = readStateComponent('tracker', { fields: [] });
    const visual = readStateComponent('visual', { fields: [] });
    const assertCurrent = () => {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision) throw conflict();
        for (const [name, captured] of [['campaign-config', campaign], ['tracker', tracker], ['visual', visual]]) {
            const view = readStateComponent(name, { fields: [] });
            if (captured.scopeId !== identity.chatId || view.scopeId !== identity.chatId || view.revision !== captured.revision) throw conflict();
        }
        if (readStateComponent('global-config', { fields: [] }).revision !== global.revision) throw conflict();
    };
    assertCurrent();
    const response = await multihogFetch('/api/generation/visual/subject', { method: 'POST', headers: getRequestHeaders(),
        body: JSON.stringify({ chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
            mutationId: generateUuid(), selector }) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'The committed image subject is unavailable.'), { code: result.code, status: response.status });
    assertCurrent();
    if (result.chatId !== identity.chatId || result.chatRevision !== identity.revision || result.visualRevision !== visual.revision
        || result.subject?.trackerRevision !== tracker.revision || result.subject?.campaignRevision !== campaign.revision) throw conflict();
    if (!uuid.test(result.subject?.id || '') || !/^[0-9a-f]{64}$/.test(result.subject?.checksum || '')) throw new Error('The server returned no valid image subject identity.');
    return Object.freeze({ chatId: identity.chatId, expectedChatRevision: identity.revision, expectedVisualRevision: visual.revision,
        target: Object.freeze({ subjectId: result.subject.id, subjectChecksum: result.subject.checksum }),
        imageType: result.subject.field === 'customLocationImages' ? 'location' : 'portrait',
        model: global.value.pollinationsModel || 'flux', source: global.value.portraitGeneratorSource || 'pollinations' });
}

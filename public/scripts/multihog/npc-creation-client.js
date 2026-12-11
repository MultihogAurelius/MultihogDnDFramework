import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { refreshDatabaseCampaign } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getRequestHeaders } from '../../script.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { runUtilityGeneration } from './utility-generation-client.js';

const conflict = () => Object.assign(new Error('The NPC creator context changed. Reopen it before adding.'), { code: 'REVISION_CONFLICT' });
async function post(action, body) {
    const response = await multihogFetch(`/api/generation/npc/create/${action}`, { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'NPC creation failed.'), { code: result.code, status: response.status });
    return result;
}

/** Capture before any dialog/provider await; neither navigation nor a rename retargets this intent. */
export async function createNpcCreator(bookName) {
    const identity = getChatIdentity();
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw conflict();
    const assertCurrent = () => {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision) throw conflict();
    };
    const contract = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken, bookName };
    const destination = await post('read', contract);
    assertCurrent();
    const resolveSource = async ({ externalKey, libraryId }) => {
        assertCurrent();
        if (libraryId) return { type: 'library', id: libraryId };
        const response = await multihogFetch('/api/generation/character/reference', { method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify({ chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
                mutationId: generateUuid(), externalKey }) });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.error || 'The native card is unavailable.'), { code: result.code });
        assertCurrent();
        return { type: 'native', ownerId: result.id, checksum: result.checksum };
    };
    let pending;
    return { assertCurrent,
        async literal(selector) {
            const source = await resolveSource(selector);
            const draft = await post('source', { ...contract, source, expectedGlobalRevision: destination.globalRevision });
            assertCurrent();
            return draft;
        },
        async generate(mode, options) {
            assertCurrent();
            if (!['minimal-review', 'adapt', 'freeform', 'archetype'].includes(mode)) throw new TypeError('Unknown NPC generation mode.');
            const context = captureUtilityEditorContext({ tracker: true, globalFields: [
                'routerConnectionSource', 'routerConnectionProfileId', 'routerCompletionPresetId', 'routerMaxTokens', 'debugMode',
            ] });
            if (!context.chat || context.chat.chatId !== identity.chatId || context.chat.revision !== identity.revision) throw conflict();
            const imported = ['minimal-review', 'adapt'].includes(mode);
            const intent = imported ? { kind: `npc-${mode}`, source: await resolveSource(options) }
                : { kind: `npc-${mode}`, name: options.name || '', concept: options.concept || '',
                    ...(mode === 'archetype' ? { archetype: options.archetype } : {}) };
            const settings = context.globalView.value;
            const headers = getRequestHeaders();
            const callerId = `panel-npc-${mode}`;
            const profile = await resolveNativeUtilityProfile({ settings: {
                connectionSource: settings.routerConnectionSource ?? 'default', connectionProfileId: settings.routerConnectionProfileId || '',
                completionPresetId: settings.routerCompletionPresetId || '', maxTokens: settings.routerMaxTokens || 0, debugMode: settings.debugMode,
            }, headers, profileKey: callerId });
            assertUtilityEditorContext(context); assertCurrent();
            const run = await runUtilityGeneration({ callerId, purpose: 'NPC Creator', scope: 'campaign',
                chatId: identity.chatId, expectedChatRevision: identity.revision, expectedGlobalRevision: context.globalView.revision,
                expectedCampaignRevision: context.campaignView.revision, expectedTrackerRevision: context.trackerView.revision,
                profileId: profile.id, expectedProfileRevision: profile.revision, intent, headers });
            assertUtilityEditorContext(context); assertCurrent();
            if (!run.output?.npc || typeof run.output.npc.name !== 'string' || typeof run.output.npc.content !== 'string'
                || !Array.isArray(run.output.npc.keywords)) throw new Error('The server returned no validated NPC preview.');
            return run.output.npc;
        },
        async add(draft) {
            assertCurrent();
            // An uncertain transport retry must reuse the same envelope, never allocate another NPC.
            const serialized = JSON.stringify(draft);
            if (pending && pending.serialized !== serialized) throw new Error('Retry the pending NPC before changing its draft.');
            pending ||= { serialized, mutationId: generateUuid() };
            let result = pending.result;
            try {
                if (!result) result = await post('commit', { chatId: identity.chatId, expectedChatRevision: identity.revision, loadToken: identity.loadToken,
                    destination, draft, mutationId: pending.mutationId });
            } catch (error) {
                if (error.status && error.status < 500) pending = undefined;
                throw error;
            }
            pending.result = result;
            assertCurrent();
            await refreshDatabaseCampaign(identity.chatId);
            assertCurrent();
            return result;
        },
    };
}

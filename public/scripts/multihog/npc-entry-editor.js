import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { resolveNativeUtilityProfile } from '../native-generation-profile.js';
import { runUtilityGeneration } from './utility-generation-client.js';
import { getRequestHeaders } from '../../script.js';

const fields = ['routerConnectionSource', 'routerConnectionProfileId', 'routerCompletionPresetId', 'routerMaxTokens', 'debugMode'];
const conflict = () => Object.assign(new Error('The NPC editor context changed. Reopen it before saving.'), { code: 'REVISION_CONFLICT' });
async function post(action, body) {
    const response = await multihogFetch(`/api/generation/npc/entry/${action}`, { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'NPC entry request failed.'), { code: result.code, status: response.status });
    return result;
}

/** The entire dialog remains bound to one loaded chat and one inspected compact entry. */
export async function createNpcEntryEditor(entryId) {
    const identity = getChatIdentity();
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw conflict();
    const assertCurrent = () => {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision) throw conflict();
    };
    const contract = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken, entryId };
    assertCurrent();
    let view = await post('read', contract);
    assertCurrent();
    return {
        get entry() { return view.entry; },
        assertCurrent,
        async saveContent(content, { fullEntry = false } = {}) {
            assertCurrent();
            const result = await post('commit', { ...contract, expectedEntryRevision: view.entry.revision,
                expectedBookRevision: view.entry.bookRevision, expectedScopeRevision: view.scopeRevision,
                content, ...(fullEntry ? { fullEntry } : {}), mutationId: generateUuid() });
            assertCurrent();
            view = result;
            return view.entry;
        },
        async generate(instructions) {
            assertCurrent();
            const context = captureUtilityEditorContext({ globalFields: fields });
            if (!context.chat || context.chat.chatId !== identity.chatId || context.chat.revision !== identity.revision) throw conflict();
            const settings = context.globalView.value;
            const headers = getRequestHeaders();
            const profile = await resolveNativeUtilityProfile({ settings: {
                connectionSource: settings.routerConnectionSource ?? 'default', connectionProfileId: settings.routerConnectionProfileId || '',
                completionPresetId: settings.routerCompletionPresetId || '', maxTokens: settings.routerMaxTokens || 0, debugMode: settings.debugMode,
            }, headers, profileKey: 'panel-npc-ai-edit' });
            assertUtilityEditorContext(context);
            assertCurrent();
            const revision = view.entry.revision;
            const run = await runUtilityGeneration({ callerId: 'panel-npc-ai-edit', purpose: 'NPC Entry Editor', scope: 'campaign',
                chatId: identity.chatId, expectedChatRevision: identity.revision, expectedGlobalRevision: context.globalView.revision,
                expectedCampaignRevision: context.campaignView.revision, profileId: profile.id, expectedProfileRevision: profile.revision,
                intent: { kind: 'npc-entry-edit', entryId: view.entry.id, entryRevision: revision, bookRevision: view.entry.bookRevision,
                    scopeRevision: view.scopeRevision, instructions }, headers });
            assertUtilityEditorContext(context);
            assertCurrent();
            if (view.entry.revision !== revision) throw conflict();
            if (typeof run.output?.bio !== 'string' || !run.output.bio.trim()) throw new Error('The server returned no validated NPC edit.');
            return run.output.bio;
        },
    };
}

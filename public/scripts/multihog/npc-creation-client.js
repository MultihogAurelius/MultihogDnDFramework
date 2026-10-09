import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { refreshDatabaseCampaign } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getRequestHeaders } from '../../script.js';

const conflict = () => Object.assign(new Error('The NPC creator context changed. Reopen it before adding.'), { code: 'REVISION_CONFLICT' });
async function post(action, body) {
    const response = await fetch(`/api/generation/npc/create/${action}`, { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body) });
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
    let pending;
    return { assertCurrent,
        async add(draft) {
            assertCurrent();
            // An uncertain transport retry must reuse the same envelope, never allocate another NPC.
            const serialized = JSON.stringify(draft);
            if (pending && pending.serialized !== serialized) throw new Error('Retry the pending NPC before changing its draft.');
            pending ||= { serialized, mutationId: crypto.randomUUID() };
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

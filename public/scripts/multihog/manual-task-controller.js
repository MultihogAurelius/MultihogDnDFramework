import { canStartServerGeneration } from '../generation-client.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';

/** Capture UI intent and affinity before yielding; the server owns the queued task. */
export function createManualTaskController({ session, submitTask, label, kind = 'state-tracker', flush, readConnection, resolveProfile, refresh,
    getIdentity = getChatIdentity, getViewSignal = getChatViewSignal }) {
    const isRunning = () => session.run?.mode === 'manual' && !['finalized', 'aborted', 'failed'].includes(session.run.status)
        && (session.run.agentKind === kind || session.run.jobs?.some(job => job.kind === kind));
    return {
        isRunning,
        async submit({ options = {}, connectionSettings, targetChatId } = {}) {
            const loaded = getIdentity(), identity = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision, loadToken: loaded.loadToken };
            const signal = getViewSignal();
            const intent = structuredClone(options);
            if (targetChatId !== undefined && identity.chatId !== targetChatId) throw Object.assign(new Error(`The ${label} target campaign changed.`), { code: 'CHAT_CHANGED' });
            if (!canStartServerGeneration(identity)) throw Object.assign(new Error(`Load a chat before running ${label}.`),
                { code: 'LOAD_TOKEN_REQUIRED' });
            const detached = () => {
                const current = getIdentity();
                return signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision;
            };
            const detachedResult = () => ({ detached: true, chatId: identity.chatId });
            await flush();
            if (detached()) return detachedResult();
            const settings = connectionSettings || await readConnection();
            if (detached()) return detachedResult();
            const profile = await resolveProfile(settings);
            if (detached()) return detachedResult();
            const result = await submitTask({ options: intent, profileId: profile.id, expectedProfileRevision: profile.revision });
            if (!detached() && result.status === 'finalized') await refresh(identity.chatId);
            return result;
        },
        stop() { return isRunning() ? session.act('stop') : Promise.resolve(false); },
    };
}

import { canStartServerGeneration } from '../generation-client.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';

/** Capture UI intent and affinity before yielding; the server owns the queued task. */
export function createManualTaskController({ session, submitTask, label, kind = 'state-tracker', flush, getSettings, resolveProfile, refresh,
    getIdentity = getChatIdentity, getViewSignal = getChatViewSignal }) {
    const isRunning = () => session.run?.mode === 'manual' && !['finalized', 'aborted', 'failed'].includes(session.run.status)
        && (session.run.agentKind === kind || session.run.jobs?.some(job => job.kind === kind));
    return {
        isRunning,
        async submit({ options = {}, connectionSettings } = {}) {
            const identity = getIdentity();
            const signal = getViewSignal();
            const intent = structuredClone(options);
            if (!canStartServerGeneration(identity)) throw Object.assign(new Error(`Load a chat before running ${label}.`),
                { code: 'LOAD_TOKEN_REQUIRED' });
            const detached = () => signal.aborted || getIdentity().chatId !== identity.chatId;
            const detachedResult = () => ({ detached: true, chatId: identity.chatId });
            await flush();
            if (detached()) return detachedResult();
            const settings = connectionSettings || await getSettings();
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

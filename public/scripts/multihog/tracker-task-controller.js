import { canStartServerGeneration } from '../generation-client.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';

/** The same foreground viewer owns manual tasks; navigation detaches UI, never cancels a queued job. */
export function createTrackerTaskController({ session, flush, getSettings, resolveProfile, refresh,
    getIdentity = getChatIdentity, getViewSignal = getChatViewSignal }) {
    return {
        async submit({ options = {}, connectionSettings } = {}) {
            const identity = getIdentity();
            const signal = getViewSignal();
            const intent = structuredClone(options);
            if (!canStartServerGeneration(identity)) throw Object.assign(new Error('Load a chat before running State Tracker.'),
                { code: 'LOAD_TOKEN_REQUIRED' });
            const detached = () => signal.aborted || getIdentity().chatId !== identity.chatId;
            const detachedResult = () => ({ detached: true, chatId: identity.chatId });
            await flush();
            if (detached()) return detachedResult();
            const settings = connectionSettings || await getSettings();
            if (detached()) return detachedResult();
            const profile = await resolveProfile(settings);
            if (detached()) return detachedResult();
            const result = await session.submitTracker({ options: intent, profileId: profile.id, expectedProfileRevision: profile.revision });
            if (!detached() && result.status === 'finalized') await refresh(identity.chatId);
            return result;
        },
        stop() { return session.run?.mode === 'manual' ? session.act('stop') : Promise.resolve(false); },
    };
}

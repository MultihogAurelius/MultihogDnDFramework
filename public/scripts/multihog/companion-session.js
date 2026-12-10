import { getChatIdentity } from '../chat-state-client.js';
import { getActiveCompanionGeneration, getUtilityGeneration, startUtilityGeneration,
    retryUtilityGeneration, abortUtilityGeneration } from './utility-generation-client.js';

/** A detachable viewer only. Closing or navigating never cancels the durable run. */
export function createCompanionSession({ identity = getChatIdentity, discover = getActiveCompanionGeneration,
    read = getUtilityGeneration, start = startUtilityGeneration, retry = retryUtilityGeneration,
    cancel = abortUtilityGeneration, capture, getHistory, refresh, adoptGeneration = async () => {},
    options = () => ({}), view = {}, pollMs = 500 } = {}) {
    let active = null;
    let preparing = false;
    const owns = session => active === session && (session.temporary
        ? (identity().state === 'unloaded' && !identity().chatId)
        : (identity().state === 'loaded' && identity().chatId === session.chatId));
    function detach() {
        if (active?.timer) clearTimeout(active.timer);
        active = null;
    }
    function display(session) { if (owns(session)) view.onStatus?.(session.run, session.error); }
    async function update(session, run) {
        if (!owns(session)) return;
        if (run?.id === session.run?.id && Number(run?.updatedAt || 0) < Number(session.run?.updatedAt || 0)) return;
        session.run = run; session.error = null;
        if (run && ['succeeded', 'cancelled', 'failed'].includes(run.status)) {
            await refresh(session.chatId, ...(session.temporary ? [{ stage: 'terminal', temporary: true, run }] : []));
            if (!owns(session)) return;
            if (run.output?.generationRunId) await adoptGeneration(run.output.generationRunId, session.chatId);
        }
        if (!owns(session)) return;
        display(session);
        if (run && ['queued', 'running', 'waiting_retry'].includes(run.status)) {
            session.timer = setTimeout(() => { session.timer = null; void poll(session); }, pollMs);
        }
    }
    async function poll(session) {
        if (!owns(session)) return;
        const runId = session.run?.id || session.runId;
        if (!runId) return;
        const version = session.version;
        try {
            const run = await read(runId, options());
            if (session.version === version) await update(session, run);
        } catch (error) { if (owns(session) && session.version === version) { session.error = error; display(session); } }
    }
    async function open() {
        detach();
        const chat = identity();
        if (chat.state !== 'loaded') { view.onStatus?.(null, null); return; }
        const session = active = { chatId: chat.chatId, temporary: false, run: null, error: null, runId: null };
        try { await update(session, await discover(chat.chatId, options())); }
        catch (error) { if (owns(session)) { session.error = error; display(session); } }
    }
    async function submit(text) {
        if (preparing || active?.error || active?.run && !['succeeded', 'cancelled'].includes(active.run.status)) {
            throw new Error('Resolve the current Companion run before sending another request.');
        }
        preparing = true;
        detach();
        const initial = identity();
        const temporary = initial.state === 'unloaded' && !initial.chatId;
        const session = active = { chatId: temporary ? '' : initial.chatId, temporary, run: null, error: null, runId: null };
        let request;
        try { request = await (temporary && getHistory ? capture(text, { history: getHistory() }) : capture(text)); }
        catch (error) { if (active === session) active = null; preparing = false; throw error; }
        if (!owns(session)) { preparing = false; return { detached: true }; }
        const chat = identity();
        if (temporary
            ? (chat.state !== 'unloaded' || !!chat.chatId || request.scope !== 'global')
            : (chat.state !== 'loaded' || request.chatId !== chat.chatId)) {
            if (active === session) active = null;
            preparing = false;
            throw new Error('The Companion chat changed before submission.');
        }
        try {
            const queued = await start({ ...request, ...options() });
            // A lost acknowledgement is recovered by discovery, never by a second action.
            if (!owns(session)) return;
            session.runId = queued.runId;
            await refresh(session.chatId, ...(temporary ? [{ stage: 'queued', temporary: true, text: request.intent?.text ?? text, runId: queued.runId }] : []));
            await update(session, await read(queued.runId, options()));
        } catch (error) {
            if (temporary && !session.runId) {
                if (active === session) active = null;
                view.onStatus?.(null, null);
            } else if (owns(session)) {
                session.error = error;
                display(session);
            }
            throw error;
        } finally { preparing = false; }
    }
    async function act(action) {
        const session = active;
        if (!session || !owns(session)) return;
        if (action === 'reconnect') {
            if (session.temporary && (session.run?.id || session.runId)) {
                session.version = (session.version || 0) + 1;
                return poll(session);
            }
            return open();
        }
        if (!session.run || session.acting) return;
        session.acting = true;
        session.version = (session.version || 0) + 1;
        if (session.timer) clearTimeout(session.timer);
        try {
            if (action === 'retry') await retry(session.run.id, options());
            else if (action === 'cancel') await cancel(session.run.id, options());
            else throw new Error('Unknown Companion action.');
            await poll(session);
        } catch (error) { if (owns(session)) { session.error = error; display(session); } }
        finally { session.acting = false; }
    }
    return { open, submit, act, detach, get run() { return active?.run || null; } };
}

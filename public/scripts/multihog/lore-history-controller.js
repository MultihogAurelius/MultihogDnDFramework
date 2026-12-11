import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, refreshDatabaseCampaign } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { listLorebookHistory, undoLorebookHistory, redoLorebookHistory, clearLorebookHistory } from '../extensions/multihog/src/state/lorebook-api.js';

/** An inspected history owns its target and retry envelope; no mutable settings publication. */
export function createLoreHistoryController({ identity = getChatIdentity, viewSignal = getChatViewSignal,
    read = readStateComponent, flush = flushStateSaves, refresh = refreshDatabaseCampaign,
    list = listLorebookHistory, undo = undoLorebookHistory, redo = redoLorebookHistory, clear = clearLorebookHistory,
    mutationId = generateUuid, notify = detail => document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail })),
} = {}) {
    const contexts = new WeakMap();
    let pendingInspection = null;
    const changed = () => Object.assign(new Error('The lore history belongs to a previous chat view. Reload it.'), { code: 'CHAT_CHANGED' });
    const assertView = context => {
        const live = identity();
        if (context.signal.aborted || live.state !== 'loaded' || live.chatId !== context.chatId) throw changed();
        if (context.scopeId) {
            const campaign = read('campaign-config', { chatId: context.chatId, fields: ['lorebookScopeId'] });
            if (campaign.scopeId !== context.chatId || (campaign.value.lorebookScopeId || context.chatId) !== context.scopeId) throw changed();
        }
    };
    function validate(result, context, request) {
        if (result?.scopeId !== context.scopeId || !/^[a-f0-9]{64}$/.test(result?.revision || '')
            || !Array.isArray(result?.history) || (request && (result.mutationId !== request.mutationId || result.action !== request.action))) {
            throw Object.assign(new Error('Invalid lore history acknowledgement. Reload before continuing.'), { code: 'INVALID_HISTORY_ACK' });
        }
    }
    async function inspect() {
        const chat = identity(), signal = viewSignal();
        if (chat.state !== 'loaded' || !chat.chatId) throw Object.assign(new Error('No chat is loaded for lore history.'), { code: 'CHAT_NOT_LOADED' });
        const context = { chatId: chat.chatId, signal, pending: null, completed: null };
        await flush(); assertView(context);
        const campaign = read('campaign-config', { chatId: chat.chatId, fields: ['lorebookScopeId'] });
        if (campaign.scopeId !== chat.chatId) throw changed();
        context.scopeId = campaign.value.lorebookScopeId || chat.chatId;
        const pending = pendingInspection && contexts.get(pendingInspection);
        if (pending?.pending && pending.chatId === context.chatId && pending.signal === signal) return pendingInspection;
        const result = await list(context.scopeId); assertView(context); validate(result, context);
        const inspection = Object.freeze({ ...result }); contexts.set(inspection, context);
        return inspection;
    }
    async function mutate(action, inspection) {
        const context = inspection && contexts.get(inspection);
        if (!context || !['undo', 'redo', 'clear'].includes(action)) throw new TypeError('An owned history inspection and action are required.');
        assertView(context);
        if (context.completed) {
            if (context.completed.action !== action) throw new Error('Inspect history again before choosing another action.');
            return context.completed;
        }
        if (context.pending && context.pending.action !== action) throw Object.assign(new Error('Retry the pending history intent or reload.'),
            { code: 'HISTORY_REVIEW_REQUIRED' });
        context.pending ||= Object.freeze({ scopeId: context.scopeId, expectedRevision: inspection.revision, mutationId: mutationId(), action });
        pendingInspection = inspection;
        if (context.running) return context.running;
        context.running = (async () => {
            const result = await ({ undo, redo, clear })[action](context.pending);
            validate(result, context, context.pending);
            const detached = context.signal.aborted || identity().chatId !== context.chatId;
            if (!detached) { await refresh(context.chatId); assertView(context); }
            context.completed = detached ? { ...result, detached: true } : result;
            context.pending = null;
            if (pendingInspection === inspection) pendingInspection = null;
            if (!detached) notify({ chatId: context.chatId, scopeId: context.scopeId, source: action === 'undo' ? 'rollback' : action,
                mutationId: result.mutationId, revision: result.revision, affectedIds: result.affectedIds || [] });
            return context.completed;
        })().finally(() => { context.running = null; });
        return context.running;
    }
    return { inspect, mutate };
}

const history = createLoreHistoryController();
export const inspectLoreHistory = () => history.inspect();
export const undoLoreHistory = inspection => history.mutate('undo', inspection);
export const redoLoreHistory = inspection => history.mutate('redo', inspection);
export const clearLoreHistory = inspection => history.mutate('clear', inspection);

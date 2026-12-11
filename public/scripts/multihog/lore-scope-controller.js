import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
import { getRequestHeaders } from '../../script.js';
import { readCampaignLoreContext, readManifestPinTarget } from './lore-catalog.js';
import { readStateComponent, refreshDatabaseCampaign, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';

export function readRouterStatus({ read = readStateComponent, context = readCampaignLoreContext } = {}) {
    const global = read('global-config', { fields: ['worldProgressionEnabled', 'worldProgressionIntervalHours'] }).value;
    const current = context();
    if (!current) return Object.freeze({ ...global, currentMemo: '', worldProgressionLastFiredPeriodLabel: '' });
    const scheduler = read('scheduler', { chatId: current.chatId, fields: ['worldProgressionLastFiredPeriodLabel'] });
    const tracker = read('tracker', { chatId: current.chatId, fields: ['currentMemo'] });
    if (scheduler.scopeId !== current.chatId || tracker.scopeId !== current.chatId) throw new Error('The router campaign is not loaded.');
    return Object.freeze({ ...global, ...scheduler.value, ...tracker.value });
}

/** A view and each retry envelope retain their immutable scope and navigation fence. */
export function createLoreScopeController({ context = readCampaignLoreContext, request = multihogFetch,
    headers = getRequestHeaders, flush = flushStateSaves, refresh = refreshDatabaseCampaign,
    mutationId = generateUuid, manifestTarget = readManifestPinTarget,
    notify = detail => document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail })),
} = {}) {
    const views = new WeakMap(), manifestViews = new WeakMap(); let pendingView = null;
    const current = target => {
        const live = context();
        return !target.signal?.aborted && live?.chatId === target.chatId && live?.scopeId === target.scopeId;
    };
    const assertCurrent = target => {
        if (!current(target)) throw Object.assign(new Error('The campaign changed. Reopen the lore panel.'), { code: 'CHAT_CHANGED' });
    };
    const post = async (endpoint, body) => {
        const response = await request(endpoint, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.error || 'Lore scope request failed.'), { code: result.code, status: response.status });
        return result;
    };
    async function inspect() {
        const target = context();
        if (!target) return null;
        const pending = pendingView && views.get(pendingView);
        if (pending?.kind === 'active' && pending.intent && !pending.completed && current(pending) && pending.signal === target.signal) return pendingView;
        let result;
        try { result = await post('/api/worldinfo/scope/view', { scopeId: target.scopeId }); }
        catch (error) { assertCurrent(target); throw error; }
        assertCurrent(target);
        if (result.scopeId !== target.scopeId || !Number.isSafeInteger(result.scopeState?.revision) || result.scopeState.revision < 0
            || !result.scopeState?.value || typeof result.scopeState.value !== 'object' || Array.isArray(result.scopeState.value)
            || !Array.isArray(result.entries)) throw new Error('Incomplete lore scope view.');
        const state = result.scopeState.value;
        if (['activeRouterKeys', 'activeWorldKeys', 'pinnedRouterKeys', 'keywordActivatedKeys', 'routerLog'].some(key =>
            state[key] !== undefined && !Array.isArray(state[key]))) throw new Error('Invalid lore scope fields.');
        const ids = new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...(state.pinnedRouterKeys || [])]);
        if (new Set(result.entries.map(row => row.id)).size !== result.entries.length
            || result.entries.some(row => !ids.has(row.id) || !row.entry)) throw new Error('Invalid scoped active-entry response.');
        const view = Object.freeze(result);
        views.set(view, { ...target, kind: 'active', revision: result.scopeState.revision, intent: null, running: null, completed: null });
        return view;
    }
    function fromManifest(item) {
        const target = manifestTarget(item);
        if (!target || target.id !== item?.id || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(target.id)
            || !Number.isSafeInteger(target.revision) || target.revision < 0) throw new TypeError('An inspected scoped manifest entry is required.');
        assertCurrent(target);
        if (manifestViews.has(item)) return manifestViews.get(item);
        const view = Object.freeze({ scopeId: target.scopeId, scopeState: { revision: target.revision, value: {} },
            entries: [{ id: target.id, entry: {} }] });
        views.set(view, { ...target, kind: 'manifest', intent: null, running: null, completed: null });
        manifestViews.set(item, view);
        return view;
    }
    async function mutate(view, operation) {
        const target = views.get(view);
        if (!target) throw new TypeError('An owned lore scope view is required.');
        assertCurrent(target);
        const { action, id, pinned } = operation;
        if (!['set-pin', 'deactivate', 'clear-log'].includes(action)
            || (action !== 'clear-log' && !view.entries.some(row => row.id === id))
            || (action === 'clear-log' && (id !== undefined || pinned !== undefined || target.kind !== 'active'))
            || (action === 'set-pin' && typeof pinned !== 'boolean')) throw new TypeError('A valid scoped activation intent is required.');
        const signature = JSON.stringify({ action, id, pinned });
        if (target.intent && signature !== target.signature) throw new Error('Retry the pending lore action or reload before choosing another.');
        if (target.completed) return target.completed;
        target.signature = signature;
        target.intent ||= Object.freeze({ scopeId: target.scopeId, expectedRevision: target.revision, mutationId: mutationId(), action, ...(id ? { id } : {}),
            ...(action === 'set-pin' ? { pinned } : {}) });
        pendingView = view;
        if (target.running) return target.running;
        target.running = (async () => {
            await flush(); assertCurrent(target);
            const result = await post('/api/worldinfo/scope/commit', target.intent);
            if (result.scopeId !== target.scopeId || result.id !== id || result.action !== action || result.mutationId !== target.intent.mutationId
                || typeof result.changed !== 'boolean' || result.revision !== target.revision + (result.changed ? 1 : 0)
                || (action === 'set-pin' && result.pinned !== pinned)) throw new Error('Invalid lore scope acknowledgement.');
            if (current(target)) await refresh(target.chatId);
            const detached = !current(target);
            target.completed = { ...result, detached };
            if (pendingView === view) pendingView = null;
            if (!detached) notify({ chatId: target.chatId, scopeId: target.scopeId, source: action,
                revision: result.revision, mutationId: result.mutationId, affectedIds: id ? [id] : [] });
            return target.completed;
        })().finally(() => { target.running = null; });
        return target.running;
    }
    return { inspect, mutate, fromManifest, isCurrent: view => Boolean(view && views.has(view) && current(views.get(view))) };
}

const scope = createLoreScopeController();
export const inspectLoreScope = () => scope.inspect();
export const changeLoreScope = (view, operation) => scope.mutate(view, operation);
export const isLoreScopeCurrent = view => scope.isCurrent(view);
export const pinManifestEntry = (item, pinned) => scope.mutate(scope.fromManifest(item), { action: 'set-pin', id: item.id, pinned });
export function isManifestPinCurrent(item) {
    try { return scope.isCurrent(scope.fromManifest(item)); } catch { return false; }
}

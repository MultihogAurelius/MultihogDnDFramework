import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { inspectEvolutionSitePreferences, commitEvolutionSitePreferences } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { evolutionIntervalHoursForSettings } from '../extensions/multihog/map-evolution-lib.js';

const id = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(value);
function nextTickMatches(before, after, minutes) {
    const hoursFor = evolutionIntervalHoursForSettings({ ...before.policy, mapEvolutionIntervalHoursBySite: before.intervals }, before.sites.find(site => site.current)?.id || '');
    const expected = { ...(before.nextDueBySite || {}) };
    for (const site of before.sites) {
        if (minutes === -1) delete expected[site.id];
        else if (hoursFor(site.id) > 0) expected[site.id] = minutes;
    }
    const actual = after.nextDueBySite;
    return actual && Object.keys(actual).length === Object.keys(expected).length
        && Object.entries(expected).every(([key, value]) => actual[key] === value);
}
function verify(view, target) {
    if (view?.chatId !== target.chatId || typeof view.scopeId !== 'string' || !view.scopeId || !/^[a-f0-9]{64}$/.test(view.token || '')
        || !['global', 'config', 'map', 'scheduler'].every(key => Number.isSafeInteger(view.revisions?.[key]) && view.revisions[key] >= 0)
        || !Array.isArray(view.sites) || view.sites.some(site => !id(site.id) || typeof site.label !== 'string' || !site.label
            || typeof site.current !== 'boolean' || !Number.isSafeInteger(site.bookRevision) || site.bookRevision < 1)
        || new Set(view.sites.map(site => site.id)).size !== view.sites.length
        || !Array.isArray(view.selectedIds) || view.selectedIds.some(value => !id(value))
        || !view.intervals || typeof view.intervals !== 'object' || Array.isArray(view.intervals) || !view.policy) {
        throw new Error('Invalid scoped Evolution site inspection.');
    }
    return structuredClone(view);
}
function sameOperations(a, b) {
    return a.length === b.length && a.every((operation, index) => operation.type === b[index].type
        && (operation.type === 'select' ? operation.ids.length === b[index].ids.length
            && operation.ids.every((value, ordinal) => value === b[index].ids[ordinal]) : operation.type === 'next-tick'
            ? operation.minutes === b[index].minutes : operation.id === b[index].id && operation.hours === b[index].hours));
}

export async function openEvolutionSiteEditor({ identity = getChatIdentity, signal = getChatViewSignal,
    inspect = inspectEvolutionSitePreferences, commit = commitEvolutionSitePreferences, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('Load an Evolution campaign first.');
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    let view = verify(await inspect({ chatId: target.chatId }), target), pending = null, running = null;
    if (!isCurrent()) throw Object.assign(new Error('The Evolution campaign changed during inspection.'), { code: 'CHAT_CHANGED' });
    async function apply(operations) {
        if (!isCurrent()) throw Object.assign(new Error('Reopen Evolution sites in the original campaign.'), { code: 'CHAT_CHANGED' });
        if (pending && !sameOperations(pending.operations, operations)) throw new Error('Resolve the pending site edit before changing another preference.');
        pending ||= { chatId: target.chatId, scopeId: view.scopeId, expectedRevisions: structuredClone(view.revisions),
            inspectionToken: view.token, mutationId: mutationId(), operations: structuredClone(operations) };
        if (running) return running;
        running = (async () => {
            let result;
            try { result = await commit(structuredClone(pending)); }
            catch (error) { if (!isCurrent()) return { ok: false, detached: true }; throw error; }
            if (!isCurrent() || result?.detached) return { ok: false, detached: true };
            if (result?.ok !== true || result.chatId !== target.chatId || result.mutationId !== pending.mutationId) throw new Error('Invalid Evolution site acknowledgement.');
            const next = verify(result.inspection, target);
            if (next.scopeId !== view.scopeId || pending.operations.some(operation => operation.type === 'select'
                ? operation.ids.length !== next.selectedIds.length || operation.ids.some((value, index) => value !== next.selectedIds[index])
                : operation.type === 'next-tick' ? !nextTickMatches(view, next, operation.minutes)
                    : operation.hours === null ? Object.hasOwn(next.intervals, operation.id) : next.intervals[operation.id] !== operation.hours)) {
                throw new Error('The site acknowledgement did not contain the requested preference.');
            }
            view = next; pending = null; return { ok: true };
        })().finally(() => { running = null; });
        return running;
    }
    function select(ids) {
        if (!isCurrent()) return Promise.reject(Object.assign(new Error('Reopen Evolution sites in the original campaign.'), { code: 'CHAT_CHANGED' }));
        if (!Array.isArray(ids) || ids.some(value => !id(value)) || new Set(ids).size !== ids.length) throw new TypeError('Select distinct mapped entry IDs.');
        if (ids.some(value => !view.sites.some(site => site.id === value))) throw new TypeError('Select mapped sites from the inspected campaign.');
        if (!pending && ids.length === view.selectedIds.length && ids.every((value, index) => value === view.selectedIds[index])) return Promise.resolve({ ok: true, changed: false });
        return apply([{ type: 'select', ids: [...ids] }]);
    }
    return { isCurrent, get view() { return structuredClone(view); }, get pending() { return Boolean(pending); }, select,
        nextTick(minutes) {
            if (!Number.isSafeInteger(minutes) || minutes < -1) throw new TypeError('Supply nonnegative due minutes or -1 to clear.');
            return apply([{ type: 'next-tick', minutes }]);
        },
        selectMode(mode) {
            if (!['all', 'none', 'current'].includes(mode)) throw new TypeError('Unknown site selection mode.');
            const sites = mode === 'current' ? view.sites.filter(site => site.current) : mode === 'all' ? view.sites : [];
            if (mode === 'current' && !sites.length) throw new Error('The party is not inside a mapped site.');
            return select(sites.map(site => site.id));
        },
        interval(siteId, hours) {
            if (!id(siteId) || (hours !== null && (!Number.isSafeInteger(hours) || hours < 0 || hours > 168))) throw new TypeError('Supply zero to 168 hours or null to inherit.');
            if (!view.sites.some(site => site.id === siteId)) throw new TypeError('Edit a mapped site from the inspected campaign.');
            return apply([{ type: 'interval', id: siteId, hours }]);
        },
    };
}

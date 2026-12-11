import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';

export function readMapRevealValue({ identity = getChatIdentity, read = readStateComponent } = {}) {
    const target = identity();
    if (target.state !== 'loaded' || !target.chatId) return false;
    const view = read('map', { chatId: target.chatId, fields: ['dungeonMapRevealAll'] });
    if (view.scopeId !== target.chatId) throw new Error('The map campaign is not loaded.');
    return Boolean(view.value.dungeonMapRevealAll);
}

/** One reveal checkbox owns one inspected campaign revision and a retained retry envelope. */
export function createMapRevealEditor({ identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, commit = commitCampaignValues, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded map campaign is required.');
    let view = read('map', { chatId: target.chatId, fields: ['dungeonMapRevealAll'] });
    if (view.scopeId !== target.chatId) throw new Error('The map campaign is not loaded.');
    let pending = null, running = null;
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    return {
        isCurrent,
        get value() { return Boolean(view.value.dungeonMapRevealAll); },
        async set(enabled) {
            if (typeof enabled !== 'boolean') throw new TypeError('Reveal All must be a boolean.');
            if (!isCurrent()) throw Object.assign(new Error('Reopen this map in its original campaign.'), { code: 'CHAT_CHANGED' });
            if (pending && pending.enabled !== enabled) throw new Error('Retry the pending Reveal All change before changing it again.');
            if (!pending && enabled === Boolean(view.value.dungeonMapRevealAll)) return { ok: true, changed: false };
            pending ||= { enabled, options: { chatId: target.chatId, component: 'map', expectedRevision: view.revision, mutationId: mutationId() } };
            if (running) return running;
            running = (async () => {
                let result;
                try { result = await commit({ dungeonMapRevealAll: pending.enabled }, pending.options); }
                catch (error) { if (!isCurrent()) return { ok: false, detached: true }; throw error; }
                if (!isCurrent()) return { ok: false, detached: true };
                if (result.scopeId !== target.chatId || result.component !== 'map' || !Number.isSafeInteger(result.revision)
                    || result.revision !== view.revision + 1 || result.value?.dungeonMapRevealAll !== pending.enabled) {
                    throw new Error('Invalid Reveal All acknowledgement. Reopen the map.');
                }
                view = result; pending = null;
                return { ok: true, changed: true };
            })().finally(() => { running = null; });
            return running;
        },
    };
}

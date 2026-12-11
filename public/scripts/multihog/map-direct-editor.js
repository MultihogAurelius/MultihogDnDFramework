import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';

const fields = ['mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen'];

/** Bounded UI drafts only; acknowledged values remain in the owning campaign component. */
export function createMapDirectEditor({ identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    commit = commitCampaignValues, register = registerStateSaveDrain, mutationId = generateUuid, onError = () => {}, onSaved = () => {} } = {}) {
    const target = identity(), fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded map campaign is required.');
    let view = read('campaign-config', { chatId: target.chatId, fields: [...fields, 'routerLookback'] });
    if (view.scopeId !== target.chatId) throw new Error('The map campaign is not loaded.');
    let staged = {}, pending = null, running = null, timer = null, unregister = null;
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('Reopen the map controls in their original campaign.'), { code: 'CHAT_CHANGED' }); };
    const cancelTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    async function flush() {
        cancelTimer();
        if (running) return running;
        running = (async () => {
            while (pending || Object.keys(staged).length) {
                assertCurrent();
                if (!pending) {
                    const values = staged; staged = {};
                    const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => view.value[key] !== value));
                    if (!Object.keys(changed).length) continue;
                    pending = { values: changed, options: { chatId: target.chatId, component: 'campaign-config',
                        expectedRevision: view.revision, mutationId: mutationId() }, reported: false };
                }
                const result = await commit(pending.values, pending.options);
                assertCurrent();
                if (result.scopeId !== target.chatId || result.component !== 'campaign-config' || !Number.isSafeInteger(result.revision)
                    || result.revision < view.revision || result.revision > view.revision + 1
                    || Object.entries(pending.values).some(([key, value]) => result.value?.[key] !== value)) {
                    throw new Error('Invalid map preference acknowledgement. Reopen the controls.');
                }
                view = { ...view, revision: result.revision, value: { ...view.value, ...pending.values } };
                pending = null;
            }
            cancelTimer(); unregister?.(); unregister = null;
            fence.removeEventListener('abort', onAbort);
            if (isCurrent()) onSaved();
        })().catch(error => {
            if (isCurrent() && !pending?.reported) { if (pending) pending.reported = true; onError(error); }
            throw error;
        }).finally(() => { running = null; });
        return running;
    }
    function stage(values, delay = 600) {
        assertCurrent();
        if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length
            || Object.entries(values).some(([key, value]) => !fields.includes(key) || (key === 'mapUpdaterDirectPrompt'
                ? typeof value !== 'string' || value.length > 100000 : key === 'mapUpdaterDirectLookback'
                    ? !Number.isSafeInteger(value) || value < 0 || value > 100 : typeof value !== 'boolean'))) {
            throw new TypeError('Valid map direct-prompt fields are required.');
        }
        // A new user edit burst inspects the latest acknowledged local component.
        // A staged, in-flight or failed burst never changes its captured base.
        if (!pending && !running && !Object.keys(staged).length) {
            const fresh = read('campaign-config', { chatId: target.chatId, fields: [...fields, 'routerLookback'] });
            if (fresh.scopeId !== target.chatId) throw new Error('The map campaign is not loaded.');
            view = fresh;
        }
        staged = { ...staged, ...values };
        if (!unregister) {
            unregister = register(flush);
            fence.addEventListener('abort', onAbort, { once: true });
        }
        cancelTimer();
        if (delay > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, delay);
    }
    function onAbort() { cancelTimer(); unregister?.(); unregister = null; staged = {}; }
    return { isCurrent, get value() { return Object.freeze({ ...view.value }); }, stage, flush,
        async save(values) { stage(values, 0); await flush(); } };
}

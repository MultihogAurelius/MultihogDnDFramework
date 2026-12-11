import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { inspectSkeletonSources, commitSkeletonSources } from '../extensions/multihog/src/state/sqlite-state-store.js';

const id = value => Number.isSafeInteger(value) && value > 0;
function verify(view, chatId) {
    if (view?.chatId !== chatId || typeof view.scopeId !== 'string' || !view.scopeId || !/^[a-f0-9]{64}$/.test(view.token || '')
        || !['mapRevision', 'configRevision', 'scopeRevision', 'chatRevision'].every(key => Number.isSafeInteger(view[key]) && view[key] >= 0)
        || !Array.isArray(view.books) || view.books.length > 64 || view.books.some(book => !id(book.id) || typeof book.name !== 'string'
            || !book.name || !Number.isSafeInteger(book.revision) || book.revision < 1) || new Set(view.books.map(book => book.id)).size !== view.books.length
        || !Array.isArray(view.selectedBookIds) || view.selectedBookIds.some(value => !id(value)) || typeof view.selectionValid !== 'boolean'
        || !['useExisting', 'useLorebooks', 'lorebookOnly'].every(key => typeof view.policy?.[key] === 'boolean')) throw new Error('Invalid scoped Skeleton source inspection.');
    return structuredClone(view);
}
const same = (a, b) => a.type === b.type && (a.type === 'policy' ? a.key === b.key && a.value === b.value
    : a.bookIds.length === b.bookIds.length && a.bookIds.every((value, index) => value === b.bookIds[index]));

export async function openSkeletonSourceEditor({ identity = getChatIdentity, signal = getChatViewSignal,
    inspect = inspectSkeletonSources, commit = commitSkeletonSources, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('Load a campaign before editing Skeleton sources.');
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    let view = verify(await inspect({ chatId: target.chatId }), target.chatId), pending = null, running = null;
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('The Skeleton source campaign changed.'), { code: 'CHAT_CHANGED' }); };
    assertCurrent();
    async function apply(operation) {
        assertCurrent();
        if (pending && !same(pending.operations[0], operation)) throw new Error('Retry the pending source change before making another edit.');
        pending ||= { chatId: target.chatId, scopeId: view.scopeId, mapRevision: view.mapRevision, configRevision: view.configRevision,
            inspectionToken: view.token, mutationId: mutationId(), operations: [structuredClone(operation)] };
        if (running) return running;
        running = (async () => {
            let result;
            try { result = await commit(structuredClone(pending)); }
            catch (error) { if (!isCurrent()) return { ok: false, detached: true }; throw error; }
            if (!isCurrent() || result?.detached) return { ok: false, detached: true };
            if (result?.ok !== true || result.chatId !== target.chatId || result.mutationId !== pending.mutationId) throw new Error('Invalid Skeleton source acknowledgement.');
            const next = verify({ ...result.inspection, books: view.books }, target.chatId);
            if (next.scopeId !== view.scopeId || next.configRevision !== view.configRevision || next.mapRevision < view.mapRevision || next.mapRevision > view.mapRevision + 1
                || (operation.type === 'policy' && operation.key === 'useLorebooks' && !operation.value && next.policy.lorebookOnly)
                || (operation.type === 'policy' ? next.policy[operation.key] !== operation.value : !next.selectionValid
                    || operation.bookIds.length !== next.selectedBookIds.length || operation.bookIds.some((value, index) => value !== next.selectedBookIds[index]))) {
                throw new Error('The source acknowledgement did not contain the requested choice.');
            }
            view = next; pending = null; return { ok: true };
        })().finally(() => { running = null; });
        return running;
    }
    return { isCurrent, get view() { return structuredClone(view); }, get pending() { return Boolean(pending); },
        select(bookIds) {
            assertCurrent();
            if (!Array.isArray(bookIds) || bookIds.some(value => !id(value) || !view.books.some(book => book.id === value))
                || new Set(bookIds).size !== bookIds.length) throw new TypeError('Select distinct scoped source-book IDs.');
            if (!pending && view.selectionValid && bookIds.length === view.selectedBookIds.length && bookIds.every((value, index) => value === view.selectedBookIds[index])) return Promise.resolve({ ok: true, changed: false });
            return apply({ type: 'select', bookIds: [...bookIds] });
        },
        policy(key, value) {
            assertCurrent();
            if (!['useExisting', 'useLorebooks', 'lorebookOnly'].includes(key) || typeof value !== 'boolean') throw new TypeError('Invalid Skeleton source policy.');
            if (!pending && view.policy[key] === value && !(key === 'useLorebooks' && !value && view.policy.lorebookOnly)) return Promise.resolve({ ok: true, changed: false });
            return apply({ type: 'policy', key, value });
        },
    };
}

import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { isArchivedQuestStatus } from '../extensions/multihog/memo-processor.js';

/** Dismissals belong to the inspected campaign, never the currently visible settings object. */
export function createQuestArchiveEditor({ identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, commit = commitCampaignValues, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded quest campaign is required.');
    let view = read('tracker', { chatId: target.chatId, fields: ['quests'] });
    if (view.scopeId !== target.chatId || !Number.isSafeInteger(view.revision)) throw new Error('The quest campaign is not loaded.');
    view = structuredClone(view);
    let pending = null, running = null;
    const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    return {
        isCurrent,
        async dismiss(questId) {
            if (!isCurrent()) throw Object.assign(new Error('Reopen the quest archive in its original campaign.'), { code: 'CHAT_CHANGED' });
            if (typeof questId !== 'string' || !questId) throw new TypeError('A quest ID is required.');
            if (pending && pending.questId !== questId) throw new Error('Retry the pending quest dismissal first.');
            if (!pending) {
                const quests = view.value.quests || [];
                const quest = quests.find(item => item.id === questId);
                if (!quest) return { ok: true, changed: false };
                if (!isArchivedQuestStatus(quest.status)) throw new Error('Only archived quests can be dismissed.');
                pending = { questId, values: { quests: quests.filter(item => item.id !== questId) },
                    options: { chatId: target.chatId, component: 'tracker', expectedRevision: view.revision, mutationId: mutationId() } };
            }
            if (running) return running;
            running = (async () => {
                const result = await commit(pending.values, pending.options);
                if (!isCurrent()) return { ok: false, detached: true };
                const quests = result?.value?.quests;
                if (result?.scopeId !== target.chatId || result.component !== 'tracker' || result.revision !== view.revision + 1
                    || !Array.isArray(quests) || quests.length !== pending.values.quests.length
                    || quests.some((quest, index) => quest.id !== pending.values.quests[index].id)) {
                    throw new Error('Invalid quest dismissal acknowledgement. Reload the campaign.');
                }
                view = structuredClone(result); pending = null;
                return { ok: true, changed: true };
            })().finally(() => { running = null; });
            return running;
        },
    };
}

const bindings = new WeakMap();

export function bindQuestArchiveDismissals(root, { refresh, report, createEditor = createQuestArchiveEditor } = {}) {
    const buttons = [...root.querySelectorAll('.rt-quest-dismiss-btn')];
    if (!buttons.length) return;
    let editor;
    try { editor = createEditor(); }
    catch (error) { buttons.forEach(button => { button.disabled = true; }); report?.(error); return; }
    let busy = false;
    for (const button of buttons) {
        const previous = bindings.get(button);
        if (previous) button.removeEventListener('click', previous);
        const onClick = async event => {
            event.stopPropagation();
            if (busy || !editor.isCurrent()) return;
            busy = true; buttons.forEach(item => { item.disabled = true; });
            try {
                const result = await editor.dismiss(button.getAttribute('data-quest-id'));
                if (result.ok && editor.isCurrent()) await refresh?.();
            } catch (error) { if (editor.isCurrent()) report?.(error); }
            finally { busy = false; if (editor.isCurrent()) buttons.forEach(item => { item.disabled = false; }); }
        };
        bindings.set(button, onClick);
        button.addEventListener('click', onClick);
    }
}

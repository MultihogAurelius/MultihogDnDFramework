import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { openSkeletonSourceEditor } from './skeleton-source-editor.js';

const bindings = new WeakMap();
export function refreshSkeletonSourceControls(root = globalThis.document) { return bindings.get(root)?.refresh(); }
/** Metadata-only, view-owned source UI. No settings object or globally activated books. */
export function bindSkeletonSourceControls(root = globalThis.document, { open = openSkeletonSourceEditor,
    identity = getChatIdentity, signal = getChatViewSignal,
    report = error => globalThis.toastr?.error(error.message, 'Skeleton sources were not changed'),
} = {}) {
    const list = root.querySelector('#rpg_world_progression_skeleton_lorebook_list');
    if (!list) return null;
    if (bindings.get(root)?.list === list) return bindings.get(root);
    bindings.get(root)?.dispose();
    const document = list.ownerDocument;
    const toggles = Object.fromEntries(['useExisting', 'useLorebooks', 'lorebookOnly'].map((key, index) => [key,
        root.querySelector('#rpg_world_progression_skeleton_' + ['use_existing', 'use_lorebooks', 'lorebook_only'][index])]));
    const refreshButton = root.querySelector('#rpg_world_progression_skeleton_lorebook_refresh');
    let editor = null, busy = false, sequence = 0;
    const listeners = [];
    const listen = (node, event, action) => { if (node) { node.addEventListener(event, action); listeners.push(() => node.removeEventListener(event, action)); } };
    const message = text => { const item = document.createElement('i'); item.textContent = text; list.replaceChildren(item); };
    const render = () => {
        const view = editor?.isCurrent() ? editor.view : null;
        for (const [key, node] of Object.entries(toggles)) if (node) {
            node.disabled = busy || !view || (key === 'lorebookOnly' && !view.policy.useLorebooks);
            node.checked = view?.policy[key] ?? false;
        }
        const sources = root.querySelector('#rpg_world_progression_skeleton_lorebook_filter_group');
        if (sources) sources.style.display = view?.policy.useLorebooks ? '' : 'none';
        const counts = root.querySelector('#rpg_world_progression_skeleton_counts');
        const only = Boolean(view?.policy.useLorebooks && view.policy.lorebookOnly);
        if (counts) { counts.style.opacity = only ? '0.4' : '1'; for (const node of counts.querySelectorAll('input')) node.disabled = only; }
        if (!view) { message('Load a campaign to inspect Skeleton sources.'); return; }
        list.replaceChildren();
        const note = document.createElement('div');
        note.textContent = !view.selectionValid ? 'Saved source choices are unavailable. Explicitly reselect sources or use all books.'
            : view.selectedBookIds.length ? 'Only checked books supply canon.' : 'All ordinary source books supply canon (no restriction).';
        list.append(note);
        const all = document.createElement('button'); all.type = 'button'; all.textContent = 'Use all source books'; all.disabled = busy;
        const rowOwner = editor;
        all.addEventListener('click', () => { if (editor === rowOwner && rowOwner.isCurrent()) void change(current => current.select([])); }); list.append(all);
        for (const book of view.books) {
            const label = document.createElement('label'), checkbox = document.createElement('input'), name = document.createElement('span');
            label.className = 'checkbox_label'; checkbox.type = 'checkbox'; checkbox.checked = view.selectedBookIds.includes(book.id); checkbox.disabled = busy;
            name.textContent = book.name;
            checkbox.addEventListener('change', () => {
                if (editor !== rowOwner || !rowOwner.isCurrent()) return;
                const checked = checkbox.checked;
                void change(current => { const ids = new Set(current.view.selectedBookIds.filter(id => current.view.books.some(book => book.id === id)));
                    if (checked) ids.add(book.id); else ids.delete(book.id);
                    return current.select([...ids].sort((a, b) => a - b)); });
            });
            label.append(checkbox, name); list.append(label);
        }
    };
    async function change(action) {
        const owner = editor;
        if (busy || !owner?.isCurrent()) return;
        busy = true; render();
        try { await action(owner); }
        catch (error) { if (editor === owner && owner.isCurrent()) report(error); }
        finally { if (editor === owner) { busy = false; render(); } }
    }
    async function refresh({ userRequested = false } = {}) {
        const target = identity(), fence = signal(), request = ++sequence;
        if (editor?.isCurrent() && (busy || editor.pending)) {
            if (userRequested) report(new Error('Retry the pending source change before refreshing.'));
            return;
        }
        editor = null; busy = false; render();
        if (target.state !== 'loaded' || !target.chatId) return;
        try {
            const loaded = await open();
            if (request !== sequence || fence.aborted || identity().chatId !== target.chatId || !loaded.isCurrent()) return;
            editor = loaded; render();
        } catch (error) {
            if (request !== sequence || fence.aborted || identity().chatId !== target.chatId) return;
            message('Skeleton sources unavailable. Reload before editing.'); report(error);
        }
    }
    for (const [key, node] of Object.entries(toggles)) listen(node, 'change', () => {
        if (node.disabled) return;
        const value = node.checked; void change(current => current.policy(key, value));
    });
    listen(refreshButton, 'click', () => { void refresh({ userRequested: true }); });
    const record = { list, refresh, dispose() { sequence++; editor = null; listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, record); render(); return record;
}

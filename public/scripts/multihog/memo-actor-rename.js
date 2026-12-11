import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, renameMemoActorValue } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { callGenericPopup, POPUP_TYPE } from '../popup.js';

const conflict = () => Object.assign(new Error('The actor editor changed. Reopen it before saving.'), { code: 'REVISION_CONFLICT' });

/** Capture once before a dialog opens. Retries retain the original mutation and revision. */
export function createMemoActorRename(actorId) {
    const identity = { ...getChatIdentity() }, signal = getChatViewSignal();
    const tracker = readStateComponent('tracker', { fields: ['memoActorBindings'] });
    const trackerRevision = tracker.revision;
    const label = tracker.value.memoActorBindings?.[actorId]?.label;
    if (identity.state !== 'loaded' || tracker.scopeId !== identity.chatId || typeof label !== 'string') throw conflict();
    let pending = null, saving = false;
    const assertCurrent = () => {
        const current = getChatIdentity();
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision) throw conflict();
    };
    return { label,
        async save(nextLabel) {
            assertCurrent();
            if (saving) throw new Error('An actor rename is already being saved.');
            if (typeof nextLabel !== 'string' || !nextLabel.trim() || nextLabel.length > 500 || /[:\[\]\r\n\x00-\x1f]/.test(nextLabel)) {
                throw new TypeError('Use a single-line actor name without colons or brackets.');
            }
            nextLabel = nextLabel.trim();
            if (pending && pending.label !== nextLabel) throw new Error('Retry the pending rename before changing the name again.');
            if (!pending && readStateComponent('tracker', { fields: [] }).revision !== trackerRevision) throw conflict();
            pending ||= { chatId: identity.chatId, actorId, label: nextLabel, expectedChatRevision: identity.revision,
                expectedTrackerRevision: trackerRevision, mutationId: generateUuid() };
            saving = true;
            try {
                const result = await renameMemoActorValue(pending);
                pending = null;
                return { ...result, detached: result.detached || signal.aborted || getChatIdentity().chatId !== identity.chatId };
            } finally { saving = false; }
        },
    };
}

export async function showMemoActorRename(editor, refresh) {
    const content = document.createElement('div');
    content.textContent = `Rename ${editor.label}`;
    const label = await callGenericPopup(content, POPUP_TYPE.INPUT, editor.label, { okButton: 'Rename', cancelButton: 'Cancel' });
    if (typeof label !== 'string') return;
    const result = await editor.save(label);
    if (result.detached) return;
    if (result.refreshRequired) throw new Error('Rename committed. Reload to refresh the actor.');
    refresh();
    toastr.success('Actor renamed.', 'Multihog');
}

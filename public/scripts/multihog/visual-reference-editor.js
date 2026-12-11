import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitVisualReferenceValue, reassignVisualReferenceValue } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { resolveImageSubjectContext } from './visual-subject-client.js';

const conflict = () => Object.assign(new Error('The image editor context changed. Reopen it before applying.'), { code: 'REVISION_CONFLICT' });

/** A manual attachment editor owns one field at an inspected visual revision, never live settings. */
export function createVisualReferenceEditor({ field, key, selector = null }) {
    if (!['customPortraits', 'customLocationImages'].includes(field) || typeof key !== 'string' || !key.trim()
        || key.length > 500 || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new TypeError('A valid visual reference target is required.');
    const identity = { ...getChatIdentity() };
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw conflict();
    let view = readStateComponent('visual', { fields: [field, 'unassignedVisualReferences'] });
    const assertCurrent = () => {
        const current = getChatIdentity();
        const live = readStateComponent('visual', { fields: [] });
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId
            || view.scopeId !== identity.chatId || live.scopeId !== identity.chatId || live.revision !== view.revision) throw conflict();
        return current.revision;
    };
    assertCurrent();
    const subject = resolveImageSubjectContext(selector || { kind: field === 'customLocationImages' ? 'location' : 'character', label: key });
    // Dialogs may be closed before resolution finishes. Keep rejection observed;
    // approval still awaits and surfaces the original failure, never falls back.
    subject.catch(() => {});
    let applying = false;
    let pending = null;
    return { assertCurrent,
        async inspectContext() {
            assertCurrent();
            const context = await subject;
            assertCurrent();
            return context;
        },
        get retainedImages() {
            return Object.freeze(Object.entries(view.value?.unassignedVisualReferences || {})
                .filter(([, record]) => record.field === field)
                .map(([id, record]) => Object.freeze({ id, label: String(record.label || 'Unnamed retained image') })));
        },
        async apply(src) {
            if (applying) throw new Error('An image change is already being saved.');
            if (src !== null && src !== undefined && typeof src !== 'string') throw new TypeError('An image reference or explicit clear is required.');
            assertCurrent();
            applying = true;
            try {
                const context = await subject;
                const expectedChatRevision = assertCurrent();
                const reference = src || null;
                if (pending && (pending.kind !== 'apply' || pending.reference !== reference)) throw new Error('Retry the pending image change before approving a different one.');
                pending ||= { kind: 'apply', reference, context: { ...context, expectedChatRevision, expectedVisualRevision: view.revision }, mutationId: generateUuid() };
                const result = await commitVisualReferenceValue(pending.reference, pending.context, pending.mutationId);
                view = { ...result, scopeId: result.scopeId, revision: result.revision };
                pending = null;
                // SQLite externalizes inline bytes in this same reference transaction.
                // Removing/replacing a reference must not delete bytes before acknowledgement,
                // nor destroy a file still used by a branch or another campaign. Media cleanup
                // belongs to the server's retention/reference audit, not this UI callback.
                assertCurrent();
                return view;
            } finally { applying = false; }
        },
        async attachRetained(unassignedId) {
            if (applying) throw new Error('An image change is already being saved.');
            assertCurrent();
            if (!Object.hasOwn(view.value?.unassignedVisualReferences || {}, unassignedId)
                || view.value.unassignedVisualReferences[unassignedId].field !== field) throw new Error('The retained image is no longer available.');
            applying = true;
            try {
                const context = await subject;
                const expectedChatRevision = assertCurrent();
                if (pending && (pending.kind !== 'reassign' || pending.unassignedId !== unassignedId)) throw new Error('Retry the pending image change before approving a different one.');
                pending ||= { kind: 'reassign', unassignedId, context: { ...context, expectedChatRevision, expectedVisualRevision: view.revision }, mutationId: generateUuid() };
                const result = await reassignVisualReferenceValue(pending.unassignedId, pending.context, pending.mutationId);
                view = { ...result, scopeId: result.scopeId, revision: result.revision };
                pending = null;
                assertCurrent();
                return view;
            } finally { applying = false; }
        },
    };
}

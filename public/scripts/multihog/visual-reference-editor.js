import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { persistPortraitSrc } from '../extensions/multihog/portrait-storage.js';

const conflict = () => Object.assign(new Error('The image editor context changed. Reopen it before applying.'), { code: 'REVISION_CONFLICT' });

/** A manual attachment editor owns one field at an inspected visual revision, never live settings. */
export function createVisualReferenceEditor({ field, key }) {
    if (!['customPortraits', 'customLocationImages'].includes(field) || typeof key !== 'string' || !key.trim()
        || key.length > 500 || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new TypeError('A valid visual reference target is required.');
    const identity = getChatIdentity();
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw conflict();
    let view = readStateComponent('visual', { fields: [field] });
    const assertCurrent = () => {
        const current = getChatIdentity();
        const live = readStateComponent('visual', { fields: [] });
        if (signal.aborted || current.state !== 'loaded' || current.chatId !== identity.chatId || current.revision !== identity.revision
            || view.scopeId !== identity.chatId || live.scopeId !== identity.chatId || live.revision !== view.revision) throw conflict();
    };
    assertCurrent();
    let applying = false;
    return { assertCurrent,
        async apply(src) {
            if (applying) throw new Error('An image change is already being saved.');
            if (src !== null && src !== undefined && typeof src !== 'string') throw new TypeError('An image reference or explicit clear is required.');
            assertCurrent();
            applying = true;
            try {
                const stored = src ? await persistPortraitSrc(src, identity.chatId, field === 'customLocationImages' ? `loc__${key}` : key) : null;
                assertCurrent();
                const references = { ...(view.value[field] || {}) };
                if (stored) references[key] = stored;
                else delete references[key];
                view = await commitCampaignValues({ [field]: references }, { component: 'visual', chatId: identity.chatId, expectedRevision: view.revision });
                // Removing/replacing a reference must not delete bytes before acknowledgement,
                // nor destroy a file still used by a branch or another campaign. Media cleanup
                // belongs to the server's retention/reference audit, not this UI callback.
                assertCurrent();
                return view;
            } finally { applying = false; }
        },
    };
}

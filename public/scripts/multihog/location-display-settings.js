import { callGenericPopup, POPUP_TYPE } from '../popup.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { commitNativeImagePreferenceIntent } from './native-agent-configuration.js';

/** A modal owns a captured choice, never a mutable campaign/settings projection. */
export async function showLocationDisplaySettings({
    root = globalThis.document, identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, flush = flushStateSaves, popup = callGenericPopup,
    commit = commitNativeImagePreferenceIntent, onSaved = () => {},
    notify = () => globalThis.toastr?.success('Location settings saved.', 'Location Settings'),
} = {}) {
    const chatId = identity().chatId || '', fence = signal();
    const current = () => !fence.aborted && (identity().chatId || '') === chatId;
    await flush(); if (!current()) return { detached: true };
    const view = read('global-config', { fields: ['locationImages'] });
    if (view.scopeId !== 'current') throw new Error('Location preferences are not loaded.');
    const body = root.createElement('div'), title = root.createElement('h3'), label = root.createElement('label'), checkbox = root.createElement('input'), note = root.createElement('p');
    title.textContent = 'Location Settings'; checkbox.type = 'checkbox'; checkbox.checked = Boolean(view.value.locationImages);
    label.append(checkbox, root.createTextNode(' Show Location Images'));
    note.textContent = 'Turning this off disables location auto-generation and Real-Time scene art. Existing saved images remain available.';
    body.append(title, label, note);
    if (!await popup(body, POPUP_TYPE.CONFIRM, '', { okButton: 'Save', cancelButton: 'Cancel', wide: false })) return { cancelled: true };
    if (!current()) return { detached: true };
    await commit({ key: 'locationImages', value: checkbox.checked }, { chatId, signal: fence, root });
    if (!current()) return { detached: true };
    await onSaved(); if (current()) notify();
    return { ok: true };
}

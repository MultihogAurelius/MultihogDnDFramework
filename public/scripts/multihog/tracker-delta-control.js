import { createOwnedPreferenceEditor } from './owned-preference-editor.js';

/** Clear only the inspected Tracker delta; a failed acknowledgement leaves the view intact. */
export function bindTrackerDeltaClear(button, {
    createEditor = () => createOwnedPreferenceEditor('tracker', {
        label: 'Tracker delta', fields: { tracker: ['lastDelta'] }, valid: (key, value) => key === 'lastDelta' && value === '',
    }), afterSaved = () => {}, report = error => globalThis.toastr?.error(error.message, 'Tracker delta was not cleared'),
} = {}) {
    let editor, running = false;
    button.addEventListener('click', async () => {
        if (running) return;
        running = true; button.disabled = true;
        try {
            if (!editor?.isCurrent()) editor = createEditor();
            await editor.save({ lastDelta: '' });
            if (editor.isCurrent()) {
                try { await afterSaved(); }
                catch (error) { console.error('[Multihog] Delta cleared; view refresh failed:', error); }
            }
        } catch (error) { report(error); }
        finally { running = false; button.disabled = false; }
    });
}

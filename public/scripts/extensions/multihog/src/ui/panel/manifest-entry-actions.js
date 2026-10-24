import { commitManifestEntry, isManifestEntryCurrent } from '../../../../../multihog/manifest-entry-controller.js';

/** Both manifest layouts use acknowledged entry intents, never editable settings projections. */
export function createManifestEntryActions({ refreshManifest, renderRouter, commit = commitManifestEntry, isCurrent = isManifestEntryCurrent,
    success = message => toastr.success(message, 'Lorebook Agent'), error = message => toastr.error(message, 'Lorebook Agent'),
    reportError = failure => console.error('[Multihog] Lore entry action failed:', failure),
}) {
    async function run(button, item, action, fields, { onCommitted = () => {}, controls = [], message } = {}) {
        if (button.disabled) return;
        button.disabled = true;
        const disabled = controls.map(control => control?.disabled);
        controls.forEach(control => { if (control) control.disabled = true; });
        try {
            const result = await commit(item, action, fields);
            if (result.detached || !isCurrent(item)) return;
            onCommitted();
            await refreshManifest(action);
            if (!isCurrent(item)) return;
            const rendered = await renderRouter();
            if (rendered?.ok === false) throw rendered.error || new Error('The entry was saved, but its view could not refresh.');
            if (isCurrent(item)) success(message || (action === 'delete' ? `Deleted "${item.label}"` : 'Entry saved.'));
        } catch (failure) {
            reportError(failure);
            if (isCurrent(item)) error(failure.message || 'The entry action failed. Reload before continuing.');
        } finally {
            button.disabled = false;
            controls.forEach((control, index) => { if (control) control.disabled = disabled[index]; });
        }
    }
    return { edit: (button, item, fields, options) => run(button, item, 'edit', fields, options),
        remove: (button, item, options) => run(button, item, 'delete', undefined, options) };
}

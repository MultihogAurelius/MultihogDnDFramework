import { pinManifestEntry, isManifestPinCurrent } from '../../../../../multihog/lore-scope-controller.js';

/** Both manifest layouts share one acknowledged, view-bound action. */
export function createManifestPinAction({ pin = pinManifestEntry, isCurrent = isManifestPinCurrent,
    refreshManifest, renderRouter, info = message => toastr.info(message, 'Lorebook Agent'),
    error = message => toastr.error(message, 'Lorebook Agent'), reportError = failure => console.error('[Multihog] Manifest pin was not saved:', failure),
}) {
    return async (button, item) => {
        if (button.disabled) return;
        button.disabled = true;
        try {
            const result = await pin(item, !item.is_pinned);
            if (result.detached || !isCurrent(item)) return;
            await refreshManifest('set-pin');
            if (!isCurrent(item)) return;
            const rendered = await renderRouter();
            if (rendered?.ok === false) throw rendered.error || new Error('The pin was saved, but the lore view could not refresh.');
            if (isCurrent(item)) info(result.pinned
                ? `Pinned "${item.label}" — always active`
                : `Unpinned "${item.label}"`);
        } catch (failure) {
            reportError(failure);
            if (isCurrent(item)) error(failure.message || 'Pin was not saved. Reload before retrying.');
        } finally { button.disabled = false; }
    };
}

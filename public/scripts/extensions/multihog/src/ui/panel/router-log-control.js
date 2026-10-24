import { inspectLoreScope, changeLoreScope, isLoreScopeCurrent } from '../../../../../multihog/lore-scope-controller.js';

/** Clearing a log never sends activation lists or edits the local scope snapshot. */
export function bindRouterLogClear({ button, renderRouter, inspect = inspectLoreScope, mutate = changeLoreScope,
    isCurrent = isLoreScopeCurrent, reportError = failure => console.error('[Multihog] Lore log clear failed:', failure),
    error = message => toastr.error(message, 'Lorebook Agent'),
}) {
    if (!button) return;
    button.addEventListener('click', async () => {
        if (button.disabled) return;
        button.disabled = true;
        let view;
        try {
            view = await inspect();
            if (!view) throw new Error('Open a campaign before clearing its lore log.');
            const result = await mutate(view, { action: 'clear-log' });
            if (result.detached || !isCurrent(view)) return;
            const rendered = await renderRouter();
            if (rendered?.ok === false) throw rendered.error || new Error('The log was cleared, but its view could not refresh.');
        } catch (failure) {
            reportError(failure);
            if (!['CHAT_CHANGED', 'CAMPAIGN_CHANGED'].includes(failure.code) && (!view || isCurrent(view))) error(failure.message);
        } finally { button.disabled = false; }
    });
}

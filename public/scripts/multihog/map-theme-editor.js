import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitMapThemeValue } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { validateMapThemeIntent, validMapThemeAcknowledgement } from './map-theme-contract.js';
import { normalizeMapTheme, normalizeSavedMapThemePresets } from '../extensions/multihog/src/state/map-themes.js';

export function readMapThemePreferences({ read = readStateComponent } = {}) {
    const view = read('global-config', { fields: ['mapTheme', 'savedMapThemePresets', 'activeMapThemePresetId'] });
    return { mapTheme: normalizeMapTheme(view.value.mapTheme), savedMapThemePresets: normalizeSavedMapThemePresets(view.value.savedMapThemePresets),
        activeMapThemePresetId: view.value.activeMapThemePresetId || '' };
}
/** Capture before dialogs, file reads or resizing; uncertain acknowledgements keep the original envelope. */
export function createMapThemeEditor({ identity = getChatIdentity, signal = getChatViewSignal, capture = captureUtilityEditorContext,
    assert = assertUtilityEditorContext, read = readMapThemePreferences, write = commitMapThemeValue, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    const current = () => !fence.aborted && (identity().chatId || '') === (target.chatId || '') && identity().state === target.state;
    let context = { ...capture({ globalFields: [] }), viewSignal: fence }, view = read(), pending, running = false;
    return { isCurrent: current, hasPending: () => !!pending, pendingType: () => pending?.operation.type,
        read: () => structuredClone(view), pendingPatch: () => pending?.operation.type === 'patch' ? structuredClone(pending.operation.values) : {},
        retry() { if (!pending) return Promise.resolve(); return this.commit(pending.operation); },
        async commit(operation) {
            validateMapThemeIntent(operation);
            if (!current() || running) throw new Error('A current, non-overlapping map theme editor is required.');
            if (pending && JSON.stringify(pending.operation) !== JSON.stringify(operation)) throw new Error('Retry the pending map theme action or reload.');
            pending ||= { operation: structuredClone(operation), context, mutationId: mutationId() };
            running = true;
            try {
                assert(pending.context);
                const result = await write(pending.operation, { context: pending.context, mutationId: pending.mutationId });
                if (!current() || result.detached) return { ...result, detached: true };
                if (!validMapThemeAcknowledgement(result, pending.operation, pending.context)) throw new Error('Invalid map theme acknowledgement. Reload before editing.');
                const next = { ...capture({ globalFields: [] }), viewSignal: fence };
                if ((next.chat?.chatId || '') !== (pending.context.chat?.chatId || '') || next.chat?.revision !== pending.context.chat?.revision || next.globalView.revision !== result.revisions['global-config']
                    || (next.chat && next.campaignView.revision !== result.revisions['campaign-config'])) throw new Error('The map theme changed after acknowledgement. Reload before editing.');
                const canonical = read();
                if (canonical.activeMapThemePresetId !== result.presetId) throw new Error('The refreshed map theme does not confirm the saved selection.');
                context = next; view = canonical; pending = null; return result;
            } finally { running = false; }
        } };
}

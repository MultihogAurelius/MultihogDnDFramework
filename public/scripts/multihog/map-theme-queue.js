import { createMapThemeEditor } from './map-theme-editor.js';
import { registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { normalizeMapTheme } from '../extensions/multihog/src/state/map-themes.js';
import { validateMapThemePatch } from './map-theme-contract.js';

export const MAP_THEME_PREVIEW_DELAY_MS = 90;
export const MAP_THEME_SAVE_DELAY_MS = 600;
/** Only transient picker values are buffered; committed configuration stays in its owning store. */
export function createMapThemeQueue({ create = createMapThemeEditor, register = registerStateSaveDrain,
    preview = () => {}, saved = () => {}, report = () => {} } = {}) {
    let editor, staged = {}, timer, previewTimer, unregister, flight;
    const stopTimers = () => { clearTimeout(timer); clearTimeout(previewTimer); timer = previewTimer = null; };
    const hasWork = () => !!flight || !!editor?.hasPending() || !!Object.keys(staged).length;
    function view() {
        if (!editor) return null;
        const value = editor.read(), patch = { ...editor.pendingPatch(), ...staged };
        if (Object.keys(patch).length) { value.mapTheme = normalizeMapTheme({ ...value.mapTheme, ...patch }); value.activeMapThemePresetId = ''; }
        return value;
    }
    async function flush() {
        stopTimers();
        if (flight) return flight;
        flight = (async () => {
            if (editor?.hasPending() && editor.pendingType() === 'patch') await editor.retry();
            while (Object.keys(staged).length) {
                const values = staged; staged = {};
                await editor.commit({ type: 'patch', values });
            }
            if (editor?.isCurrent()) saved(editor.read());
        })().finally(() => {
            flight = null;
            if (!hasWork()) { unregister?.(); unregister = null; }
        });
        return flight;
    }
    return { hasWork, view, flush,
        stage(values, immediate = false) {
            validateMapThemePatch(values);
            if (editor?.hasPending() && editor.pendingType() !== 'patch') throw new Error('Retry the pending map theme action or reload.');
            if (!hasWork()) editor = create();
            if (!editor.isCurrent()) throw new Error('The map theme view changed. Reopen its controls.');
            staged = { ...staged, ...structuredClone(values) };
            unregister ||= register(flush); stopTimers();
            if (immediate) { preview(view()); return flush(); }
            previewTimer = setTimeout(() => { previewTimer = null; if (editor.isCurrent()) preview(view()); }, MAP_THEME_PREVIEW_DELAY_MS);
            timer = setTimeout(() => { timer = null; void flush().catch(report); }, MAP_THEME_SAVE_DELAY_MS);
            return Promise.resolve();
        },
        async review() {
            await flush();
            if (!editor?.hasPending()) editor = create();
            if (!editor.isCurrent()) throw new Error('The map theme view changed. Reopen its controls.');
            return editor;
        } };
}

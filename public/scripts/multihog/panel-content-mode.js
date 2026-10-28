/** Presentation only. Rebuilding the integrated panel always starts on Tracker. */
export function createPanelContentMode({ storage = () => globalThis.localStorage } = {}) {
    let mode = 'tracker';
    return {
        read: () => mode,
        reset() { mode = 'tracker'; return mode; },
        set(value, { persist = true } = {}) {
            if (value !== 'tracker' && value !== 'agent') throw new TypeError('Unknown Multihog panel view.');
            mode = value;
            if (persist) {
                try {
                    storage()?.setItem('rpg_tracker_content_mode', mode);
                    storage()?.removeItem('rpg_tracker_agent_visible');
                } catch { /* UI preferences may be unavailable in private browser contexts. */ }
            }
            return mode;
        },
    };
}
const contentMode = createPanelContentMode();
export const getPanelContentMode = () => contentMode.read();
export const setPanelContentMode = (mode, options) => contentMode.set(mode, options);
export const resetPanelContentMode = () => contentMode.reset();

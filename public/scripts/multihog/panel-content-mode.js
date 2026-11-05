/** Presentation only. Rebuilding the integrated panel always starts on Tracker. */
export function createPanelContentMode() {
    let mode = 'tracker';
    return {
        read: () => mode,
        reset() { mode = 'tracker'; return mode; },
        set(value) {
            if (value !== 'tracker' && value !== 'agent') throw new TypeError('Unknown Multihog panel view.');
            mode = value;
            return mode;
        },
    };
}
const contentMode = createPanelContentMode();
export const getPanelContentMode = () => contentMode.read();
export const setPanelContentMode = mode => contentMode.set(mode);
export const resetPanelContentMode = () => contentMode.reset();

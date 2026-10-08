import { commitGlobalValues } from '../state/sqlite-state-store.js';
import { readPanelAppearance, scalePanelBackgroundImage, PANEL_BG_TRACKER_KEYS, PANEL_BG_AGENT_KEYS } from '../ui/panel/panel-appearance.js';

/** Captures the inspected revision before file reading/resizing can yield. */
export function createPanelBackgroundController(keys, {
    read = readPanelAppearance, commit = commitGlobalValues, scale = scalePanelBackgroundImage,
} = {}) {
    if (![PANEL_BG_TRACKER_KEYS, PANEL_BG_AGENT_KEYS].some(known =>
        ['dayKey', 'nightKey', 'strengthKey'].every(key => keys?.[key] === known[key]))) {
        throw new TypeError('Unknown panel background owner.');
    }
    return {
        read,
        async setImage(which, readSource) {
            if (!['day', 'night'].includes(which)) throw new TypeError('Unknown background slot.');
            const view = read();
            let source = String(await readSource() || '').trim();
            if (source.startsWith('data:image/')) source = await scale(source);
            else if (source && !/^https?:\/\//i.test(source)) throw new TypeError('Use an https image URL or upload an image file.');
            return commit({ [which === 'day' ? keys.dayKey : keys.nightKey]: source }, { expectedRevision: view.revision });
        },
        async setStrength(value, view = read()) {
            const strength = Number(value);
            if (!Number.isFinite(strength) || strength < 0 || strength > 100) throw new TypeError('Overlay strength must be between 0 and 100.');
            return commit({ [keys.strengthKey]: Math.round(strength) }, { expectedRevision: view.revision });
        },
    };
}

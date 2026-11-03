import { createPanelBackgroundController } from '../../features/panel-background-controller.js';
import { applyPanelBackgroundToDom, getPanelBgConfig, readPanelAppearance, PANEL_BG_TRACKER_KEYS, PANEL_BG_AGENT_KEYS } from './panel-appearance.js';

function renderPanelBackgroundControls(idPrefix, keys, value, root) {
    const field = suffix => root.getElementById(`${idPrefix}_${suffix}`);
    const cfg = getPanelBgConfig(value, keys);
    for (const [suffix, src] of [['preview', cfg.daySrc], ['night_preview', cfg.nightSrc]]) {
        const preview = field(suffix);
        if (preview) preview.style.backgroundImage = src ? `url(${JSON.stringify(src)})` : 'none';
    }
    const overlay = field('overlay'), label = field('overlay_val'), url = field('url');
    if (overlay) overlay.value = String(Math.round(cfg.strength * 100));
    if (label) label.textContent = `${Math.round(cfg.strength * 100)}%`;
    if (url) url.value = /^https?:\/\//i.test(cfg.daySrc) ? cfg.daySrc : '';
}

/** Read-only refresh of both owned field groups, independent of event binding. */
export function refreshPanelBackgroundControls(root = document) {
    if (!root.getElementById('rpg_tracker_panel_bg_overlay') && !root.getElementById('rpg_agent_panel_bg_overlay')) return;
    const { value } = readPanelAppearance();
    renderPanelBackgroundControls('rpg_tracker_panel_bg', PANEL_BG_TRACKER_KEYS, value, root);
    renderPanelBackgroundControls('rpg_agent_panel_bg', PANEL_BG_AGENT_KEYS, value, root);
}

/** Background controls own only their panel's three fields, never a flat settings snapshot. */
export function bindPanelBackgroundControls({ idPrefix, keys, dayToast, nightToast, readFile }) {
    const controller = createPanelBackgroundController(keys);
    const field = suffix => document.getElementById(`${idPrefix}_${suffix}`);
    let busy = false;
    let strengthView = null;
    const syncUi = () => renderPanelBackgroundControls(idPrefix, keys, controller.read().value, document);
    const save = async (operation, successMessage) => {
        if (busy) return;
        busy = true;
        const controls = ['upload', 'file', 'night_upload', 'night_file', 'clear', 'night_clear', 'url', 'overlay']
            .map(field).filter(Boolean);
        controls.forEach(control => { control.disabled = true; });
        let saved = false;
        try {
            await operation();
            saved = true;
        } catch (error) {
            toastr.error(error.message, 'Panel background was not saved');
        } finally {
            busy = false;
            controls.forEach(control => { control.disabled = false; });
            strengthView = null;
            syncUi();
        }
        if (saved) {
            try { applyPanelBackgroundToDom(); }
            catch (error) { toastr.error(error.message, 'Saved background display refresh failed'); return; }
            if (successMessage) toastr.success(successMessage, 'Multihog');
        }
    };
    for (const [which, prefix, successMessage] of [['day', '', dayToast], ['night', 'night_', nightToast]]) {
        const upload = field(`${prefix}upload`), input = field(`${prefix}file`);
        upload?.addEventListener('click', () => input?.click());
        input?.addEventListener('change', () => {
            const file = input.files?.[0];
            input.value = '';
            if (file) void save(() => controller.setImage(which, () => readFile(file)), successMessage);
        });
        field(`${prefix}clear`)?.addEventListener('click', () => {
            void save(() => controller.setImage(which, () => ''));
        });
    }
    const url = field('url');
    url?.addEventListener('change', () => {
        const source = url.value;
        void save(() => controller.setImage('day', () => source));
    });
    const overlay = field('overlay');
    overlay?.addEventListener('input', () => {
        strengthView ||= controller.read();
        const label = field('overlay_val');
        if (label) label.textContent = `${overlay.value}%`;
    });
    overlay?.addEventListener('change', () => {
        const value = overlay.value, view = strengthView || controller.read();
        void save(() => controller.setStrength(value, view));
    });
    syncUi();
    return syncUi;
}

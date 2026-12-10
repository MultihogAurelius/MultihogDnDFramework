import { readStateComponent } from '../state/sqlite-state-store.js';

/**
 * Resolve the active Multihog Settings appearance ('light' or 'dark').
 * @returns {'dark'|'light'}
 */
export function getActiveSettingsTheme() {
    const overlay = typeof document !== 'undefined' ? document.getElementById('rt-settings-overlay') : null;
    if (overlay?.classList?.contains('rt-so-mode-dark')) return 'dark';
    if (overlay?.classList?.contains('rt-so-mode-light')) return 'light';
    const view = readStateComponent('global-config', { fields: ['settingsOverlayAppearance'] });
    const raw = String(view?.value?.settingsOverlayAppearance || 'light').toLowerCase();
    return raw === 'dark' ? 'dark' : 'light';
}

/**
 * Apply `.rt-settings-popup` and `data-rt-theme="light"|"dark"` to a popup dialog or modal element.
 * @param {Popup|HTMLElement|null|undefined} popupOrEl
 * @param {'dark'|'light'} [mode]
 * @returns {HTMLElement|null}
 */
export function applySettingsThemeToPopup(popupOrEl, mode) {
    const target = /** @type {HTMLElement|null} */ (popupOrEl && typeof popupOrEl === 'object' && 'dlg' in popupOrEl ? popupOrEl.dlg : popupOrEl);
    if (!target || !target.classList || typeof target.setAttribute !== 'function') return null;
    const resolved = mode === 'light' || mode === 'dark' ? mode : getActiveSettingsTheme();
    target.classList.add('rt-settings-popup');
    target.setAttribute('data-rt-theme', resolved);
    return target;
}

/**
 * Sync any currently open `.rt-settings-popup` elements when the Settings Light/Dark toggle changes.
 * @param {'dark'|'light'} [mode]
 */
export function syncOpenSettingsPopupsTheme(mode) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const resolved = mode === 'light' || mode === 'dark' ? mode : getActiveSettingsTheme();
    document.querySelectorAll('.rt-settings-popup').forEach((el) => {
        applySettingsThemeToPopup(/** @type {HTMLElement} */ (el), resolved);
    });
}

/**
 * Wrap Popup options so `onOpen` guarantees `.rt-settings-popup` and `data-rt-theme` are applied.
 * @param {Record<string, any>} [popupOptions]
 * @returns {Record<string, any>}
 */
export function withSettingsPopupTheme(popupOptions = {}) {
    const userOnOpen = popupOptions?.onOpen;
    return {
        ...popupOptions,
        onOpen: async (popup) => {
            applySettingsThemeToPopup(popup);
            if (typeof userOnOpen === 'function') {
                return await userOnOpen(popup);
            }
        },
    };
}

/**
 * Show a confirm-style Popup themed to match the Multihog Settings window.
 * @param {string|null} header
 * @param {string|HTMLElement|null} text
 * @param {Record<string, any>} [popupOptions]
 * @param {{ Popup?: any, POPUP_TYPE?: any, PopupUtils?: any } | null} [popupService]
 */
export async function showSettingsConfirmPopup(header, text, popupOptions = {}, popupService = null) {
    const mod = popupService || await import('../../../../popup.js');
    const PopupClass = mod?.Popup;
    const PopupTypeEnum = mod?.POPUP_TYPE;
    const Utils = mod?.PopupUtils;
    const themedOptions = withSettingsPopupTheme(popupOptions);

    if (typeof PopupClass === 'function' && typeof Utils?.BuildTextWithHeader === 'function' && PopupTypeEnum?.CONFIRM != null) {
        const popup = new PopupClass(
            Utils.BuildTextWithHeader(header, text),
            PopupTypeEnum.CONFIRM,
            '',
            themedOptions,
        );
        applySettingsThemeToPopup(popup);
        return await popup.show();
    }

    return await PopupClass.show.confirm(header, text, themedOptions);
}

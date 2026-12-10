import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const state = {
    overlayClasses: new Set(['rt-so-mode-light']),
    appearance: 'light',
    openPopups: [],
};

vi.mock('../../../popup.js', () => ({
    Popup: class {},
    POPUP_TYPE: { CONFIRM: 1 },
    PopupUtils: { BuildTextWithHeader: (h, t) => t },
}));

vi.mock('../src/state/sqlite-state-store.js', () => ({
    readStateComponent: vi.fn(() => ({ revision: 1, value: { settingsOverlayAppearance: state.appearance } })),
}));

function makeEl(initialClasses = []) {
    const classes = new Set(initialClasses);
    const attrs = new Map();
    return {
        classList: {
            add: (...names) => names.forEach(n => classes.add(n)),
            remove: (...names) => names.forEach(n => classes.delete(n)),
            contains: (n) => classes.has(n),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
    };
}

describe('Multihog Settings popup theming', () => {
    beforeEach(() => {
        state.overlayClasses = new Set(['rt-so-mode-light']);
        state.appearance = 'light';
        state.openPopups = [];
        globalThis.document = {
            getElementById: (id) => (id === 'rt-settings-overlay'
                ? { classList: { contains: (n) => state.overlayClasses.has(n) } }
                : null),
            querySelectorAll: (sel) => (sel === '.rt-settings-popup' ? state.openPopups : []),
        };
    });

    it('applies .rt-settings-popup and mirrors light/dark data-rt-theme from the Settings overlay', async () => {
        const { applySettingsThemeToPopup, syncOpenSettingsPopupsTheme, withSettingsPopupTheme } = await import('../src/ui/settings-popup.js');

        const dlgLight = makeEl(['popup']);
        applySettingsThemeToPopup({ dlg: dlgLight });
        expect(dlgLight.classList.contains('rt-settings-popup')).toBe(true);
        expect(dlgLight.getAttribute('data-rt-theme')).toBe('light');

        state.overlayClasses = new Set(['rt-so-mode-dark']);
        const dlgDark = makeEl(['popup']);
        const userOnOpen = vi.fn();
        const opts = withSettingsPopupTheme({ onOpen: userOnOpen });
        await opts.onOpen({ dlg: dlgDark });
        expect(dlgDark.classList.contains('rt-settings-popup')).toBe(true);
        expect(dlgDark.getAttribute('data-rt-theme')).toBe('dark');
        expect(userOnOpen).toHaveBeenCalledOnce();

        state.openPopups = [dlgLight, dlgDark];
        syncOpenSettingsPopupsTheme('dark');
        expect(dlgLight.getAttribute('data-rt-theme')).toBe('dark');
        expect(dlgDark.getAttribute('data-rt-theme')).toBe('dark');
    });

    it('removes unconditional tag-library light overrides and enforces opaque .rt-settings-popup themes', () => {
        const style = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
        expect(style).not.toContain('body:has(.rt-settings-overlay.rt-so-mode-light) .rt-tag-library-modal');
        expect(style).not.toContain('.rt-tag-library-modal.rt-theme-light');
        expect(style).toContain('.rt-settings-popup[data-rt-theme="light"] .rt-tag-library-modal');
        expect(style).toContain('.rt-tag-library-modal .rt-tag-library-rendered-tray');
        expect(style).toContain('.rt-settings-popup {');
        expect(style).toContain('.rt-settings-popup[data-rt-theme="light"] {');
        expect(style).toContain('--rt-sp-bg: #f3f5f8;');
        expect(style).toContain('.rt-settings-popup[data-rt-theme="light"]::backdrop');
        expect(style).toContain('animation: none !important;');
        expect(style).toContain('opacity: 1 !important;');
        expect(style).toContain('backdrop-filter: none !important;');
    });

    it('attaches .rt-settings-popup and data-rt-theme synchronously before popup.show()', async () => {
        const { showSettingsConfirmPopup } = await import('../src/ui/settings-popup.js');
        const dlg = makeEl(['popup']);
        let themeAtShowTime = null;
        let hasClassAtShowTime = false;
        class FakePopup {
            constructor() { this.dlg = dlg; }
            async show() {
                hasClassAtShowTime = this.dlg.classList.contains('rt-settings-popup');
                themeAtShowTime = this.dlg.getAttribute('data-rt-theme');
                return 1;
            }
        }
        await showSettingsConfirmPopup('Title', 'Body', {}, {
            Popup: FakePopup,
            POPUP_TYPE: { CONFIRM: 1 },
            PopupUtils: { BuildTextWithHeader: (_h, t) => t },
        });
        expect(hasClassAtShowTime).toBe(true);
        expect(themeAtShowTime).toBe('light');
    });
});

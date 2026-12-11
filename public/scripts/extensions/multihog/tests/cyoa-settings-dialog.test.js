import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ editor: null, popup: null, dlg: null, style: vi.fn() }));
vi.mock('../../../popup.js', () => ({
    POPUP_TYPE: { CONFIRM: 1 }, POPUP_RESULT: { YES: 1 },
    Popup: class {
        constructor(html) { this.dlg = fixture.dlg; this.html = html; fixture.popup = this; }
        async show() {}
    },
}));
vi.mock('../../../multihog/cyoa-configuration-editor.js', () => ({
    createCyoaConfigurationEditor: async () => fixture.editor,
    readCyoaVisualConfiguration: () => fixture.editor.read(),
}));
vi.mock('../../../multihog/cyoa-style.js', async importOriginal => ({
    ...await importOriginal(),
    updateCyoaStyle: fixture.style,
}));
vi.mock('../memo-processor.js', () => ({ escapeHtml: value => String(value).replaceAll('<', '&lt;') }));
import { showCyoaSettingsPopup } from '../../../multihog/cyoa-settings-dialog.js';

describe('direct CYOA settings dialog', () => {
    let controls;
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('toastr', { error: vi.fn(), success: vi.fn() });
        controls = [{ disabled: false }, { disabled: true }];
        fixture.dlg = {
            querySelector: selector => selector === '#cyoa-prompt-textarea' ? { value: '<custom prompt>' } : null,
            querySelectorAll: selector => selector === 'button' ? controls : [],
            addEventListener: vi.fn(),
        };
        fixture.editor = { read: () => ({ presets: {}, slots: [{ type: 'narrative' }] }), commit: vi.fn(async () => ({})), isCurrent: () => true };
    });

    it('captures one editor and waits for acknowledged Apply before closing', async () => {
        let acknowledge;
        fixture.editor.commit.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
        await showCyoaSettingsPopup();
        const closing = fixture.popup.onClosing({ result: 1 });
        expect(controls.every(control => control.disabled)).toBe(true);
        expect(await fixture.popup.onClosing({ result: 1 })).toBe(false);
        expect(fixture.style).not.toHaveBeenCalled();
        acknowledge({});
        expect(await closing).toBe(true);
        expect(fixture.editor.commit).toHaveBeenCalledOnce();
        expect(fixture.editor.commit).toHaveBeenCalledWith(expect.objectContaining({ type: 'settings', values: expect.objectContaining({ customPromptText: '<custom prompt>' }) }));
        expect(controls.map(control => control.disabled)).toEqual([false, true]);
        expect(fixture.style).toHaveBeenCalledOnce();
    });

    it('retains the dialog and draft when the revisioned write fails', async () => {
        fixture.editor.commit.mockRejectedValue(new Error('Revision conflict'));
        await showCyoaSettingsPopup();
        expect(await fixture.popup.onClosing({ result: 1 })).toBe(false);
        expect(toastr.error).toHaveBeenCalledWith('Revision conflict', 'CYOA was not saved');
        expect(fixture.style).not.toHaveBeenCalled();
        expect(controls.map(control => control.disabled)).toEqual([false, true]);
    });

    it('does not refresh another campaign after a detached acknowledgement', async () => {
        fixture.editor.commit.mockResolvedValue({ detached: true });
        await showCyoaSettingsPopup();
        expect(await fixture.popup.onClosing({ result: 1 })).toBe(true);
        expect(fixture.style).not.toHaveBeenCalled();
    });

    it('Cancel does not write the local draft', async () => {
        await showCyoaSettingsPopup();
        expect(await fixture.popup.onClosing({ result: 0 })).toBe(true);
        expect(fixture.editor.commit).not.toHaveBeenCalled();
    });

    afterEach(() => vi.unstubAllGlobals());

    it('reflects each border and stripe toggle in the preview and live style', async () => {
        const { updateCyoaStyle } = await vi.importActual('../../../multihog/cyoa-style.js');
        const style = {};
        vi.stubGlobal('document', { getElementById: () => style });
        const preview = {};
        fixture.dlg.querySelector = selector => {
            const cfg = fixture.editor.read();
            return {
                '#cyoa-style-preview': preview,
                '#cyoa-border-custom': { checked: Boolean(cfg.buttonBorderColor) },
                '#cyoa-border-color': { value: cfg.buttonBorderColor },
                '#cyoa-accent-custom': { checked: Boolean(cfg.choiceAccentColor) },
                '#cyoa-accent-color': { value: cfg.choiceAccentColor },
                '#cyoa-mech-accent-custom': { checked: Boolean(cfg.mechAccentColor) },
                '#cyoa-mech-accent-color': { value: cfg.mechAccentColor },
            }[selector] ?? null;
        };

        fixture.editor.read = () => ({
            mechColor: '#ffc966',
            buttonBorderColor: '',
            choiceAccentColor: '',
            mechAccentColor: '',
        });
        await showCyoaSettingsPopup({ visualsOnly: true });
        updateCyoaStyle();
        expect(preview.innerHTML).toContain('border-left:none;padding-left:0');
        expect(preview.innerHTML).toContain('border:1px solid transparent;');
        expect(preview.innerHTML).not.toContain('border-left:3px');
        expect(style.textContent).toContain('border-color: transparent !important;');
        expect(style.textContent).toContain('border-left: none !important;');
        expect(style.textContent).not.toContain('border-left: 3px');

        fixture.editor.read = () => ({
            buttonBorderColor: '#123456',
            choiceAccentColor: '#112233',
            mechAccentColor: '#445566',
        });
        await showCyoaSettingsPopup({ visualsOnly: true });
        updateCyoaStyle();
        expect(preview.innerHTML).toContain('border:1px solid rgba(18,52,86,0.55);');
        expect(preview.innerHTML).toContain('border-left:2px solid rgba(17,34,51,0.45);');
        expect(preview.innerHTML).toContain('border-left:3px solid rgba(68,85,102,0.45);');
        expect(style.textContent).toContain('border-color: rgba(18,52,86,0.75) !important;');
        expect(style.textContent).toContain('border-left: 2px solid rgba(17,34,51,0.45) !important;');
        expect(style.textContent).toContain('border-left: 3px solid rgba(68,85,102,0.45) !important;');
    });

    it('saves only appearance from General & Visuals with separate mechanics colors', async () => {
        const query = fixture.dlg.querySelector;
        const swatches = {
            '#cyoa-mech-color': { value: '#112233' },
            '#cyoa-mech-bg-color': { value: '#445566' },
        };
        fixture.dlg.querySelector = selector => swatches[selector] ?? query(selector);
        fixture.editor.read = () => ({ mechColor: '#112233' });
        await showCyoaSettingsPopup({ visualsOnly: true });

        expect(fixture.popup.html).not.toContain('id="cyoa-prompt-textarea"');
        expect(fixture.popup.html).toContain('id="cyoa-mech-bg-color" value="#112233"');
        expect(await fixture.popup.onClosing({ result: 1 })).toBe(true);
        const [operation] = fixture.editor.commit.mock.calls[0];
        expect(operation.values).toMatchObject({ mechColor: '#112233', mechBgColor: '#445566' });
        expect(operation.values).not.toHaveProperty('slots');
        expect(operation.values).not.toHaveProperty('customPromptText');
    });

    it('sends the legacy mechanics background only when a mechanics color changes', async () => {
        const query = fixture.dlg.querySelector;
        const text = { value: '#112233' };
        fixture.dlg.querySelector = selector => {
            if (selector === '#cyoa-mech-color') return text;
            if (selector === '#cyoa-mech-bg-color') return { value: '#112233' };
            return query(selector);
        };
        fixture.editor.read = () => ({ mechColor: '#112233' });
        await showCyoaSettingsPopup({ visualsOnly: true });

        expect(await fixture.popup.onClosing({ result: 1 })).toBe(true);
        expect(fixture.editor.commit.mock.calls[0][0].values).not.toHaveProperty('mechBgColor');
        text.value = '#445566';
        expect(await fixture.popup.onClosing({ result: 1 })).toBe(true);
        expect(fixture.editor.commit.mock.calls[1][0].values)
            .toMatchObject({ mechColor: '#445566', mechBgColor: '#112233' });
    });
});

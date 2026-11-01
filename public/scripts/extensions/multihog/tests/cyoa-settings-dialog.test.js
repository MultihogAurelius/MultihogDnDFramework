import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ editor: null, popup: null, dlg: null, style: vi.fn() }));
vi.mock('../../../popup.js', () => ({
    POPUP_TYPE: { CONFIRM: 1 }, POPUP_RESULT: { YES: 1 },
    Popup: class {
        constructor(html) { this.dlg = fixture.dlg; this.html = html; fixture.popup = this; }
        async show() {}
    },
}));
vi.mock('../../../multihog/cyoa-configuration-editor.js', () => ({ createCyoaConfigurationEditor: async () => fixture.editor }));
vi.mock('../../../multihog/cyoa-style.js', () => ({ readCyoaStyleSettings: () => ({}), updateCyoaStyle: fixture.style }));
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
});

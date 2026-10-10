import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewRetainedImage } from '../../../multihog/retained-image-review.js';

describe('explicit retained image owner review', () => {
    let editor, context, refresh;
    beforeEach(() => {
        vi.stubGlobal('document', { createElement: tag => ({ tag, children: [], value: '',
            append(...children) { this.children.push(...children); } }) });
        vi.stubGlobal('fetch', vi.fn());
        editor = { assertCurrent: vi.fn(), retainedImages: [{ id: 'first', label: '<Unproven actor>' }, { id: 'second', label: 'Another actor' }],
            attachRetained: vi.fn().mockResolvedValue({ revision: 4 }) };
        context = { callGenericPopup: vi.fn(async content => { content.children[1].value = 'second'; return true; }), POPUP_TYPE: { CONFIRM: 1 } };
        refresh = vi.fn();
    });
    afterEach(() => vi.unstubAllGlobals());
    it('uses direct DOM references and attaches only the explicitly selected record after confirmation', async () => {
        expect(await reviewRetainedImage(editor, context, refresh)).toBe(true);
        expect(editor.attachRetained).toHaveBeenCalledWith('second');
        const content = context.callGenericPopup.mock.calls[0][0];
        expect(content.children[1].children[0].textContent).toBe('<Unproven actor>');
        expect(content.children[1].children[0].innerHTML).toBeUndefined();
        expect(refresh).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('cancelled review and empty lists make no write', async () => {
        context.callGenericPopup.mockResolvedValue(false);
        expect(await reviewRetainedImage(editor, context, refresh)).toBe(false);
        editor.retainedImages = [];
        expect(await reviewRetainedImage(editor, context, refresh)).toBe(false);
        expect(editor.attachRetained).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
        expect(context.callGenericPopup).toHaveBeenCalledOnce();
    });
    it('navigation during review and failed acknowledgement cannot report successful refresh', async () => {
        editor.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('Navigation'); });
        await expect(reviewRetainedImage(editor, context, refresh)).rejects.toThrow('Navigation');
        expect(editor.attachRetained).not.toHaveBeenCalled();
        editor.attachRetained.mockRejectedValueOnce(new Error('Conflict'));
        await expect(reviewRetainedImage(editor, context, refresh)).rejects.toThrow('Conflict');
        expect(refresh).not.toHaveBeenCalled();
    });
});

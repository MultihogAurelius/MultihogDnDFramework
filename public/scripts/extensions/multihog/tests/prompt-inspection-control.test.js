import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ read: vi.fn(), current: vi.fn(), show: vi.fn() }));
vi.mock('../../../../lib.js', () => ({ DiffMatchPatch: vi.fn(), DOMPurify: {} }));
vi.mock('../../../popup.js', () => ({ POPUP_TYPE: { TEXT: 1 }, Popup: class { show = state.show; } }));
vi.mock('../../../utils.js', () => ({ copyText: vi.fn() }));
vi.mock('../../../prompt-inspection-client.js', () => ({
    createPromptInspectionReader: () => ({ read: state.read, assertCurrent: state.current }),
}));
import { bindPromptInspectionControl } from '../../../itemized-prompts.js';

afterEach(() => vi.unstubAllGlobals());
function fixture() {
    vi.resetAllMocks();
    state.read.mockResolvedValue({ available: false, message: 'No retained prompt.' });
    vi.stubGlobal('document', { createElement: () => ({ style: {}, append: vi.fn() }) });
    const error = vi.fn(); vi.stubGlobal('toastr', { error });
    return { element: new EventTarget(), error };
}
it('replaces the rendered control binding instead of retaining another message target', async () => {
    const { element } = fixture();
    bindPromptInspectionControl(element, { messageId: 'old' });
    bindPromptInspectionControl(element, { messageId: 'current' });
    element.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(state.show).toHaveBeenCalledTimes(1));
    expect(state.read).toHaveBeenCalledExactlyOnceWith('current');
    bindPromptInspectionControl(element, { messageId: null });
    element.dispatchEvent(new Event('click'));
    expect(state.read).toHaveBeenCalledTimes(1);
});
it('reports a failed or stale read without displaying prompt evidence', async () => {
    const { element, error } = fixture();
    state.read.mockRejectedValue(new Error('The chat changed.'));
    bindPromptInspectionControl(element, { messageId: 'message' });
    element.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('The chat changed.', 'Prompt inspection unavailable'));
    expect(state.show).not.toHaveBeenCalled();
});

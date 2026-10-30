import { expect, it, vi } from 'vitest';
const popup = vi.hoisted(() => vi.fn());
vi.mock('../../../popup.js', () => ({ callGenericPopup: popup, POPUP_TYPE: { CONFIRM: 1 } }));
import { bindNpcRelationshipControls } from '../../../multihog/npc-relationship-controls.js';
class Control extends EventTarget { value = ''; style = {}; disabled = false; hidden = false; }
function fixture(options = {}) {
    const nodes = new Map(); for (const field of ['friendship', 'affection']) for (const kind of ['slider', 'input', 'fill', 'tier']) nodes.set(`#rt-npc-detail-${field}-${kind}`, new Control());
    nodes.set('.rt-npc-log-clear-btn', new Control()); nodes.set('.rt-npc-log-container', new Control());
    const root = { isConnected: true, querySelector: selector => nodes.get(selector), ownerDocument: { createElement: () => new Control() }, append: vi.fn() };
    const view = { friendship: 0, affection: 2 }; let pending = false;
    const editor = { max: 150, isCurrent: () => true, get hasPending() { return pending; }, get relationship() { return { ...view }; }, save: vi.fn() };
    const afterSaved = vi.fn(), report = vi.fn();
    const binding = bindNpcRelationshipControls(root, editor, { afterSaved, report, confirmClear: () => true, ...options });
    return { nodes, editor, view, afterSaved, report, root, binding, setPending(value) { pending = value; } };
}
it('a slider preview does not change canonical data or background cards until acknowledged', async () => {
    const f = fixture(), slider = f.nodes.get('#rt-npc-detail-friendship-slider'); let release;
    f.editor.save.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    slider.value = '25'; slider.dispatchEvent(new Event('input')); expect(f.view.friendship).toBe(0); expect(f.afterSaved).not.toHaveBeenCalled();
    slider.dispatchEvent(new Event('change')); expect(slider.disabled).toBe(true); expect(f.editor.save).toHaveBeenCalledWith({ type: 'set', field: 'friendship', value: 25 });
    f.view.friendship = 25; release({ detached: false }); await vi.waitFor(() => expect(f.afterSaved).toHaveBeenCalledOnce()); expect(slider.disabled).toBe(false);
});
it('an uncertain failure restores the acknowledged preview and exposes an exact Retry with other edits locked', async () => {
    const f = fixture(), slider = f.nodes.get('#rt-npc-detail-friendship-slider');
    f.editor.save.mockImplementationOnce(async () => { f.setPending(true); throw new Error('lost acknowledgement'); });
    slider.value = '25'; slider.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(slider.value).toBe('0'); expect(slider.disabled).toBe(true);
    expect(f.root.append.mock.calls[0][0].hidden).toBe(false);
    f.editor.save.mockImplementation(async () => { f.setPending(false); f.view.friendship = 25; return { detached: false }; });
    await f.binding.retry(); expect(f.editor.save.mock.calls[1]).toEqual(f.editor.save.mock.calls[0]); expect(slider.value).toBe('25');
});
it('clear-log hides history only after acknowledgement and incomplete negative typing remains a draft', async () => {
    const f = fixture(), input = f.nodes.get('#rt-npc-detail-friendship-input'), log = f.nodes.get('.rt-npc-log-container'); let release;
    input.value = '-'; input.dispatchEvent(new Event('input')); expect(input.value).toBe('-'); expect(f.editor.save).not.toHaveBeenCalled();
    f.editor.save.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    f.nodes.get('.rt-npc-log-clear-btn').dispatchEvent(new Event('click')); expect(log.style.display).toBeUndefined();
    await vi.waitFor(() => expect(f.editor.save).toHaveBeenCalledOnce());
    release({ detached: false }); await vi.waitFor(() => expect(log.style.display).toBe('none'));
});
it('uses the core asynchronous confirmation and never a blocking browser-native dialog', async () => {
    popup.mockResolvedValueOnce(true);
    const f = fixture({ confirmClear: undefined }); f.editor.save.mockResolvedValue({ detached: false });
    f.nodes.get('.rt-npc-log-clear-btn').dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(f.editor.save).toHaveBeenCalledWith({ type: 'clear-log' }));
    expect(popup).toHaveBeenCalledWith(expect.stringContaining('Relationship values will be kept'), 1, '', { okButton: 'Clear Log', cancelButton: 'Cancel' });
});
it('a canceled or detached confirmation cannot dispatch a mutation', async () => {
    let release; const f = fixture({ confirmClear: () => new Promise(resolve => { release = resolve; }) });
    const button = f.nodes.get('.rt-npc-log-clear-btn'); button.dispatchEvent(new Event('click')); expect(button.disabled).toBe(true);
    release(false); await vi.waitFor(() => expect(button.disabled).toBe(false)); expect(f.editor.save).not.toHaveBeenCalled();
    button.dispatchEvent(new Event('click')); f.editor.isCurrent = () => false; release(true);
    await vi.waitFor(() => expect(button.disabled).toBe(false)); expect(f.editor.save).not.toHaveBeenCalled();
});

vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { INPUT: 2 } }));
import { describe, it, expect, vi } from 'vitest';
import { bindEvolutionNextDueControl } from '../../../multihog/evolution-next-due-control.js';

async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
function fixture() {
    const button = new EventTarget(), fence = new AbortController(); button.disabled = false;
    let target = { state: 'loaded', chatId: 'a' };
    const editor = { isCurrent: () => !fence.signal.aborted, pending: false, nextTick: vi.fn(async () => ({ ok: true })) };
    const options = { identity: () => target, signal: () => fence.signal, flush: vi.fn(async () => {}), open: vi.fn(async () => editor),
        prompt: vi.fn(() => 'Day 1, 00:00'), parse: vi.fn(() => 0), render: vi.fn(), notify: vi.fn(), report: vi.fn() };
    const binding = bindEvolutionNextDueControl(button, options);
    return { button, editor, options, binding, click: () => button.dispatchEvent(new Event('click')),
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}
describe('captured Evolution next-tick UI', () => {
    it('accepts midnight, clears explicitly and paints only after acknowledgement', async () => {
        const f = fixture(); let finish;
        f.editor.nextTick.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        f.click(); await settle(); expect(f.editor.nextTick).toHaveBeenCalledWith(0);
        expect(f.options.render).not.toHaveBeenCalled(); expect(f.button.disabled).toBe(true);
        finish({ ok: true }); await settle(); expect(f.options.notify).toHaveBeenCalledOnce();
        f.options.prompt.mockReturnValueOnce(''); f.click(); await settle(); expect(f.editor.nextTick).toHaveBeenLastCalledWith(-1);
    });
    it('retries a pending original due time before showing another prompt', async () => {
        const f = fixture(); f.editor.nextTick.mockImplementationOnce(async () => { f.editor.pending = true; throw new Error('lost acknowledgement'); });
        f.click(); await settle(); expect(f.options.report).toHaveBeenCalledOnce();
        f.click(); await settle(); expect(f.options.prompt).toHaveBeenCalledOnce();
        expect(f.editor.nextTick.mock.calls).toEqual([[0], [0]]);
    });
    it('does not schedule after cancellation, invalid time or failed inspection', async () => {
        const f = fixture(); f.options.prompt.mockReturnValueOnce(null); f.click(); await settle();
        f.options.parse.mockReturnValueOnce(-1); f.click(); await settle();
        f.options.open.mockRejectedValueOnce(new Error('inspection unavailable')); f.click(); await settle();
        expect(f.editor.nextTick).not.toHaveBeenCalled(); expect(f.options.report).toHaveBeenCalledTimes(2);
    });
    it('fences navigation during inspection and during acknowledgement', async () => {
        const f = fixture(); f.options.open.mockImplementationOnce(async () => { f.navigate(); return f.editor; });
        f.click(); await settle(); expect(f.editor.nextTick).not.toHaveBeenCalled();
        const g = fixture(); g.editor.nextTick.mockImplementationOnce(async () => { g.navigate(); return { ok: true }; });
        g.click(); await settle(); expect(g.options.render).not.toHaveBeenCalled(); expect(g.options.notify).not.toHaveBeenCalled();
    });
    it('blocks overlapping clicks and removes its listener on disposal', async () => {
        const f = fixture(); f.click(); f.click(); await settle(); expect(f.options.open).toHaveBeenCalledOnce();
        expect(bindEvolutionNextDueControl(f.button, f.options)).toBe(f.binding);
        f.binding.dispose(); f.click(); await settle(); expect(f.options.open).toHaveBeenCalledOnce();
    });
});

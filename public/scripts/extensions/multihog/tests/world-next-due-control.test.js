vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { INPUT: 2 } }));
import { describe, expect, it, vi } from 'vitest';
import { bindWorldNextDueControl } from '../../../multihog/world-next-due-control.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';

class Button extends EventTarget { disabled = false; }
function fixture() {
    const button = new Button(), fence = new AbortController(), drains = new Set(), receipts = new Map();
    let target = { state: 'loaded', chatId: 'a' }, revision = 3;
    const value = { worldProgressionLastFiredPeriodLabel: 'Day 1, 01:00', worldProgressionNextDueAtMinutes: -1, use24hTime: true };
    const read = vi.fn(component => ({ component, scopeId: component === 'global-config' ? 'current' : 'a', revision,
        value: component === 'scheduler' ? structuredClone(value) : component === 'tracker' ? { currentMemo: '[TIME]\nCurrent Time: 02:00 AM, Day 1\n[/TIME]' } : { worldProgressionIntervalHours: 24 } }));
    const write = vi.fn(async (changes, options) => {
        if (!receipts.has(options.mutationId)) {
            expect(options.expectedRevision).toBe(revision); Object.assign(value, changes); revision++;
            receipts.set(options.mutationId, read('scheduler'));
        }
        return receipts.get(options.mutationId);
    });
    const prompt = vi.fn(() => 'Day 1, 00:30'), render = vi.fn(), notify = vi.fn(), report = vi.fn(), flush = vi.fn(async () => {});
    const identity = () => target, signal = () => fence.signal;
    const createEditor = options => createOwnedPreferenceEditor('scheduler', { label: 'World clock', fields: { scheduler: ['worldProgressionNextDueAtMinutes'] },
        valid: (_key, value) => Number.isSafeInteger(value) && value >= -1 }, { ...options, campaign: write, mutationId: () => 'next-due',
        register: drain => { drains.add(drain); return () => drains.delete(drain); } });
    const options = { identity, signal, read, createEditor, prompt, flush, render, notify, report };
    const control = bindWorldNextDueControl(button, options);
    return { button, options, control, prompt, flush, render, notify, report, write, read, drains, value,
        click() { button.dispatchEvent(new Event('click')); }, navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}
describe('captured World next-due control', () => {
    it('binds once without writes and edits only the due field at its captured scheduler revision', async () => {
        const f = fixture(); expect(f.write).not.toHaveBeenCalled(); expect(bindWorldNextDueControl(f.button, f.options)).toBe(f.control);
        f.click(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.write).toHaveBeenCalledExactlyOnceWith({ worldProgressionNextDueAtMinutes: 30 },
            { chatId: 'a', component: 'scheduler', expectedRevision: 3, mutationId: 'next-due' });
        expect(f.value.worldProgressionLastFiredPeriodLabel).toBe('Day 1, 01:00'); expect(f.render).toHaveBeenCalledOnce();
    });
    it('accepts midnight and blank clearing without backdating the factual watermark', async () => {
        for (const [input, expected] of [['Day 1, 00:00', 0], ['', -1]]) {
            const f = fixture(); f.prompt.mockReturnValueOnce(input); f.click(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
            expect(f.write.mock.calls[0][0]).toEqual({ worldProgressionNextDueAtMinutes: expected }); expect(f.value.worldProgressionLastFiredPeriodLabel).toBe('Day 1, 01:00');
        }
    });
    it('cancels or rejects invalid input without a mutation or false success', async () => {
        const f = fixture(); f.prompt.mockReturnValueOnce(null); f.click(); await vi.waitFor(() => expect(f.button.disabled).toBe(false));
        expect(f.write).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
        f.prompt.mockReturnValueOnce('invalid'); f.click(); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.write).not.toHaveBeenCalled();
    });
    it('does not write after navigation while the native input is open', async () => {
        const f=fixture();let finish;f.prompt.mockImplementationOnce(() => new Promise(resolve => { finish=resolve; }));
        f.click();await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledOnce());f.navigate();finish('Day 1, 00:30');
        await vi.waitFor(() => expect(f.button.disabled).toBe(false));expect(f.write).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();
    });
    it('keeps an uncertain request and retries it before opening another dialog', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost override response'));
        f.click(); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.notify).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(f.button.disabled).toBe(false)); f.click(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]); expect(f.prompt).toHaveBeenCalledOnce(); expect(f.drains.size).toBe(0);
    });
    it('does not prompt or write after navigation during the shared drain', async () => {
        const f = fixture(); f.flush.mockImplementationOnce(async () => { f.navigate(); }); f.click();
        await vi.waitFor(() => expect(f.button.disabled).toBe(false)); expect(f.prompt).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
    });
    it('fences a dialog that returns after navigation and suppresses late acknowledgements', async () => {
        const f = fixture(); f.prompt.mockImplementationOnce(() => { f.navigate(); return 'Day 1, 00:30'; }); f.click();
        await vi.waitFor(() => expect(f.button.disabled).toBe(false)); expect(f.write).not.toHaveBeenCalled();
        const g = fixture(); let finish;
        g.write.mockImplementationOnce((changes, options) => new Promise(resolve => { finish = () => resolve({ component: 'scheduler', scopeId: 'a', revision: options.expectedRevision + 1, value: changes }); }));
        g.click(); await vi.waitFor(() => expect(g.write).toHaveBeenCalledOnce()); g.navigate(); finish();
        await vi.waitFor(() => expect(g.button.disabled).toBe(false)); expect(g.notify).not.toHaveBeenCalled(); expect(g.render).not.toHaveBeenCalled(); expect(g.report).not.toHaveBeenCalled();
    });
    it('blocks overlaps, rejects failed reads and removes its event binding on disposal', async () => {
        const f = fixture(); f.read.mockImplementationOnce(() => { throw new Error('unavailable'); }); f.click(); f.click();
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.write).not.toHaveBeenCalled(); f.control.dispose(); f.click(); expect(f.prompt).not.toHaveBeenCalled();
    });
});

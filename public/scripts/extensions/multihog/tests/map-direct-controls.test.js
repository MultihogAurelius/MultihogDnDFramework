import { describe, expect, it, vi } from 'vitest';
import { bindMapDirectControls } from '../../../multihog/map-direct-controls.js';

function control() { return { value: '', hidden: false, disabled: false, textContent: '', handlers: {}, focus: vi.fn(),
    classList: { toggle: vi.fn() }, setAttribute: vi.fn(), addEventListener(type, fn) { this.handlers[type] = fn; } }; }
function fixture(options = {}) {
    let current = true;
    const toggle = control(), panel = control(), input = control(), lookback = control(), button = control(), status = control();
    const elements = { '.rt-map-updater-direct-toggle': toggle, '.rt-map-updater-direct-panel': panel, '.rt-map-updater-direct-input': input,
        '.rt-map-updater-direct-lookback': lookback, '.rt-map-updater-direct-status': status };
    const root = { querySelector: key => elements[key] || null, querySelectorAll: () => [button] };
    const editor = { value: { mapUpdaterDirectPrompt: 'Saved instruction', mapUpdaterDirectLookback: 12, mapUpdaterDirectPromptOpen: false },
        isCurrent: () => current, stage: vi.fn(), flush: vi.fn(async () => {}), save: vi.fn(async () => {}) };
    const task = { isCurrent: () => current, run: vi.fn(async () => ({ ok: true })) }, notify = vi.fn(), refresh = vi.fn(async () => {});
    const bound = bindMapDirectControls(root, { createEditor: () => editor, captureTask: () => task, notify, onSuccess: refresh,
        summarize: result => ({ kind: result.ok ? 'success' : 'error', message: 'Completed' }), ...options });
    return { ...bound, root, toggle, panel, input, lookback, button, status, task, notify, refresh, navigate() { current = false; } };
}
describe('acknowledged map direct-prompt form', () => {
    it('does not save on binding and stages only the input field', () => {
        const f = fixture(); expect(f.panel.hidden).toBe(true); expect(f.input.value).toBe('Saved instruction');
        expect(f.editor.stage).not.toHaveBeenCalled(); expect(f.editor.save).not.toHaveBeenCalled();
        f.input.value = 'New instruction'; f.input.handlers.input();
        expect(f.editor.stage).toHaveBeenCalledWith({ mapUpdaterDirectPrompt: 'New instruction' });
        const again = bindMapDirectControls(f.root);
        expect(again.editor).toBe(f.editor); expect(again.run).toBe(f.run);
    });
    it('waits for the field drain, result, clear acknowledgement and refresh before claiming success', async () => {
        const f = fixture(); let saved, cleared, refreshed;
        f.editor.flush.mockImplementationOnce(() => new Promise(resolve => { saved = resolve; }));
        f.editor.save.mockImplementationOnce(() => new Promise(resolve => { cleared = resolve; }));
        f.refresh.mockImplementationOnce(() => new Promise(resolve => { refreshed = resolve; }));
        const pending = f.run(); expect(f.input.disabled).toBe(true); expect(f.task.run).not.toHaveBeenCalled();
        await f.run(); saved(); await vi.waitFor(() => expect(f.editor.save).toHaveBeenCalled());
        expect(f.task.run).toHaveBeenCalledTimes(1); expect(f.task.run).toHaveBeenCalledWith({ lookback: 12, instruction: 'Saved instruction', siteId: null });
        expect(f.editor.save).toHaveBeenCalledWith({ mapUpdaterDirectPrompt: '' }); expect(f.input.value).toBe('Saved instruction');
        expect(f.editor.stage).toHaveBeenCalledWith({ mapUpdaterDirectLookback: 12, mapUpdaterDirectPrompt: 'Saved instruction' }, 0);
        expect(f.notify).not.toHaveBeenCalled(); cleared(); await vi.waitFor(() => expect(f.refresh).toHaveBeenCalled());
        expect(f.notify).not.toHaveBeenCalled(); refreshed(); await pending;
        expect(f.notify).toHaveBeenCalledWith('success', 'Completed'); expect(f.input.value).toBe(''); expect(f.input.disabled).toBe(false);
    });
    it('does not start a job or clear input after a failed save', async () => {
        const f = fixture(); f.editor.flush.mockRejectedValueOnce(new Error('Revision conflict')); await f.run();
        expect(f.task.run).not.toHaveBeenCalled(); expect(f.input.value).toBe('Saved instruction');
        expect(f.notify).toHaveBeenCalledWith('error', 'Revision conflict'); expect(f.input.disabled).toBe(false);
    });
    it('does not submit or publish into a campaign selected during the drain', async () => {
        const f = fixture(); let finish;
        f.editor.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.run(); f.navigate(); finish(); await pending;
        expect(f.task.run).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    });
    it('keeps inspector instructions private while still saving the owning lookback preference', async () => {
        const f = fixture({ siteId: 'LOC:7', siteRoot: 'Ward' });
        expect(f.input.value).toBe(''); f.input.value = 'Only this site'; f.input.handlers.input(); await f.run();
        expect(f.editor.stage).toHaveBeenCalledTimes(1);
        expect(f.editor.stage).toHaveBeenCalledWith({ mapUpdaterDirectLookback: 12 }, 0);
        expect(f.editor.save).not.toHaveBeenCalled(); expect(f.task.run).toHaveBeenCalledWith({ lookback: 12, instruction: 'Only this site', siteId: 'LOC:7' });
    });
    it('does not open the panel until the explicit toggle save is acknowledged', async () => {
        const f = fixture(); let finish;
        f.editor.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.toggle.handlers.click({ preventDefault() {}, stopPropagation() {} });
        expect(f.panel.hidden).toBe(true); expect(f.toggle.disabled).toBe(true);
        finish(); await pending; expect(f.panel.hidden).toBe(false); expect(f.toggle.disabled).toBe(false);
    });
});

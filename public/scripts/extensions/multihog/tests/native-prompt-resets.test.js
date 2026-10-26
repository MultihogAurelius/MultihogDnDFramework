import { describe, it, expect, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ Popup: { show: { confirm: vi.fn() } }, POPUP_RESULT: {} }));
import { createPromptResetController } from '../../../multihog/prompt-release-controller.js';
import { bindNativePromptResets } from '../../../multihog/native-prompt-resets.js';

function fixture() {
    let chatId = 'a'; const fence = new AbortController();
    const view = { chatId: 'a', chatRevision: 8, expectedRevisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 1, tracker: 4 },
        release: { version: 'release', fingerprint: 'factory' }, changedCategories: [] };
    const inspect = vi.fn(async () => structuredClone(view));
    const acknowledge = input => ({ ...structuredClone(input), ok: true, release: view.release, revisions: view.expectedRevisions });
    const commit = vi.fn(async input => acknowledge(input));
    const controller = createPromptResetController({ identity: () => ({ state: 'loaded', chatId }), signal: () => fence.signal, inspect, commit, mutationId: () => 'reset-id' });
    return { controller, inspect, commit, acknowledge, fence, navigate() { chatId = 'b'; fence.abort(); } };
}
describe('captured native prompt resets', () => {
    it('sends a preset and captured revisions, never incoming prompt bodies or release acknowledgement', async () => {
        const f = fixture(); await f.controller.reset('core');
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ chatId: 'a', expectedChatRevision: 8,
            expectedRevisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 1, tracker: 4 }, fingerprint: 'factory', mutationId: 'reset-id', preset: 'core' });
    });
    it('retries the exact uncertain reset before accepting a different preset', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new Error('lost reset acknowledgement'));
        await expect(f.controller.reset('all')).rejects.toThrow('lost reset');
        await expect(f.controller.reset('core')).rejects.toThrow('pending prompt reset'); await f.controller.reset('all');
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]); expect(f.inspect).toHaveBeenCalledOnce();
    });
    it('singleflights inspection and rejects a different in-flight preset', async () => {
        const f = fixture(); let release; f.inspect.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ chatId: 'a', chatRevision: 8,
            expectedRevisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 1, tracker: 4 }, release: { version: 'release', fingerprint: 'factory' }, changedCategories: [] }); }));
        const a = f.controller.reset('core'), b = f.controller.reset('core');
        await expect(f.controller.reset('stock')).rejects.toThrow('running prompt reset'); release(); await Promise.all([a, b]); expect(f.commit).toHaveBeenCalledOnce();
    });
    it('fences navigation and malformed acknowledgements without clearing pending intent', async () => {
        const f = fixture(); f.commit.mockResolvedValueOnce({ ok: true, chatId: 'other' });
        await expect(f.controller.reset('core')).rejects.toThrow('acknowledgement'); expect(f.controller.pending).toBe(true);
        const g = fixture(); g.inspect.mockImplementationOnce(async () => { g.navigate(); return { chatId: 'a', chatRevision: 8,
            expectedRevisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 1, tracker: 4 }, release: { version: 'release', fingerprint: 'factory' }, changedCategories: [] }; });
        await expect(g.controller.reset('core')).resolves.toEqual({ detached: true }); expect(g.commit).not.toHaveBeenCalled();
    });
    it('waits for acknowledgement before UI success, skips reconfirmation on retry and disposes listeners', async () => {
        const f = fixture(), button = new EventTarget(); button.disabled = false;
        const root = { querySelector: id => id === '#rpg_tracker_btn_reset_prompt' ? button : null };
        const confirm = vi.fn(() => true), report = vi.fn(), render = vi.fn(), notify = vi.fn();
        const binding = bindNativePromptResets(root, { create: () => f.controller, signal: () => f.fence.signal, confirm, report, render, notify });
        f.commit.mockRejectedValueOnce(new Error('lost reset ack')); button.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(report).toHaveBeenCalled()); expect(render).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
        expect(confirm).toHaveBeenCalledOnce(); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        binding.dispose(); button.dispatchEvent(new Event('click')); expect(f.commit).toHaveBeenCalledTimes(2);
    });
    it('cancellation and late navigation never render a successful reset into another campaign', async () => {
        const f = fixture(), button = new EventTarget(); button.disabled = false;
        const root = { querySelector: id => id === '#rpg_tracker_btn_reset_prompt' ? button : null }, confirm = vi.fn(() => false), render = vi.fn();
        bindNativePromptResets(root, { create: () => f.controller, signal: () => f.fence.signal, confirm, render, notify: vi.fn(), report: vi.fn() });
        button.dispatchEvent(new Event('click')); expect(f.inspect).not.toHaveBeenCalled(); confirm.mockReturnValueOnce(true);
        f.commit.mockImplementationOnce(async input => { f.navigate(); return f.acknowledge(input); }); button.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce()); expect(render).not.toHaveBeenCalled();
    });
});

import { describe, it, expect, vi } from 'vitest';
import { createRuntimePowerController, bindRuntimePower } from '../../../multihog/runtime-power.js';

function fixture() {
    let target = { state: 'loaded', chatId: 'a' }, revision = 4;
    const fence = new AbortController(), onSaved = vi.fn(), read = vi.fn(() => ({ scopeId: 'current', revision, value: { enabled: true } }));
    const commit = vi.fn(async request => ({ ...request, cancelledRunIds: [] })), flush = vi.fn(async () => {});
    const controller = createRuntimePowerController({ identity: () => target, signal: () => fence.signal,
        read, commit, flush, mutationId: () => 'power-nonce', onSaved });
    return { controller, read, commit, flush, onSaved, fence,
        setRevision(value) { revision = value; }, navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}
describe('captured runtime power intent', () => {
    it('drains other owners before inspecting and sends only an immutable power intent', async () => {
        const f = fixture(); f.flush.mockImplementation(async () => { f.setRevision(5); });
        await f.controller.set(false);
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ chatId: 'a', enabled: false, expectedRevision: 5, mutationId: 'power-nonce' });
        expect(f.onSaved).toHaveBeenCalledOnce();
    });
    it('singleflights identical clicks and rejects an opposite action even during the initial drain', async () => {
        const f = fixture(); let drain;
        f.flush.mockImplementation(() => new Promise(resolve => { drain = resolve; }));
        const first = f.controller.set(false);
        expect(f.controller.set(false)).toBe(first);
        await expect(f.controller.set(true)).rejects.toThrow('different power action');
        drain(); await first; expect(f.commit).toHaveBeenCalledOnce();
    });
    it('retains the exact nonce, revision and target after an uncertain failure without a fresh drain', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new Error('lost acknowledgement'));
        await expect(f.controller.set(false)).rejects.toThrow('lost'); f.setRevision(99);
        await expect(f.controller.set(true)).rejects.toThrow('pending power');
        await f.controller.set(false);
        expect(f.commit.mock.calls[1]).toEqual(f.commit.mock.calls[0]); expect(f.flush).toHaveBeenCalledOnce();
    });
    it('never dispatches if navigation occurs while draining', async () => {
        const f = fixture(); f.flush.mockImplementation(async () => f.navigate());
        await expect(f.controller.set(false)).rejects.toThrow('campaign changed'); expect(f.commit).not.toHaveBeenCalled();
    });
    it('a late acknowledgement cannot paint the new view or redirect its original target', async () => {
        const f = fixture(); let finish;
        f.commit.mockImplementation(request => new Promise(resolve => { finish = () => resolve(request); }));
        const saved = f.controller.set(false); await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce());
        f.navigate(); finish(); await saved;
        expect(f.onSaved).not.toHaveBeenCalled(); expect(f.commit.mock.calls[0][0].chatId).toBe('a');
    });
    it('does not retarget an uncertain failed action after navigation', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new Error('offline'));
        await expect(f.controller.set(false)).rejects.toThrow('offline'); f.navigate();
        await expect(f.controller.set(false)).rejects.toThrow('pending power'); expect(f.commit).toHaveBeenCalledOnce();
    });
    it('allows global-only power when no chat is selected', async () => {
        const commit = vi.fn(async request => request);
        const controller = createRuntimePowerController({ identity: () => ({ state: 'idle', chatId: null }), signal: () => new AbortController().signal,
            flush: async () => {}, read: () => ({ scopeId: 'current', revision: 0 }), commit, mutationId: () => 'global-only' });
        await controller.set(false); expect(commit.mock.calls[0][0].chatId).toBe('');
    });
});

class Control extends EventTarget { checked = true; disabled = false; }
it('both power surfaces wait for acknowledgement, survive rebind and report failure without false state', async () => {
    const nodes = new Map([['#rpg_tracker_enabled', new Control()], ['#rpg-tracker-enable-btn', new Control()]]);
    const root = { querySelector: id => nodes.get(id) }, f = fixture(), report = vi.fn(); let enabled = true, finish;
    const render = vi.fn(() => { nodes.get('#rpg_tracker_enabled').checked = enabled; });
    const apply = f.commit.getMockImplementation();
    f.commit.mockImplementation(request => new Promise(resolve => { finish = () => { enabled = request.enabled; resolve(apply(request)); }; }));
    const createController = hooks => createRuntimePowerController({ identity: () => ({ state: 'loaded', chatId: 'a' }),
        signal: () => f.fence.signal, flush: f.flush, read: f.read, commit: f.commit, onSaved: hooks.onSaved, mutationId: () => 'ui-power' });
    const options = { read: () => ({ value: { enabled } }), signal: () => f.fence.signal, createController, render, report };
    const binding = bindRuntimePower(root, options), old = nodes.get('#rpg-tracker-enable-btn');
    old.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce());
    expect(nodes.get('#rpg_tracker_enabled').checked).toBe(true); expect(old.disabled).toBe(true);
    const replacement = new Control(); nodes.set('#rpg-tracker-enable-btn', replacement);
    expect(bindRuntimePower(root, options).controller).toBe(binding.controller); expect(replacement.disabled).toBe(true);
    finish(); await vi.waitFor(() => expect(replacement.disabled).toBe(false)); expect(nodes.get('#rpg_tracker_enabled').checked).toBe(false);
    old.dispatchEvent(new Event('click')); expect(f.commit).toHaveBeenCalledOnce();
    f.commit.mockRejectedValueOnce(new Error('offline'));
    replacement.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(nodes.get('#rpg_tracker_enabled').checked).toBe(false);
    // A committed feed can arrive after the lost acknowledgement. Retry the
    // retained intent, not the opposite of the newly displayed state.
    enabled = true; render(); f.commit.mockResolvedValueOnce({});
    replacement.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(f.commit).toHaveBeenCalledTimes(3));
    expect(f.commit.mock.calls[2]).toEqual(f.commit.mock.calls[1]);
});

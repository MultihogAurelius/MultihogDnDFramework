import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { wireAgentActivity } from '../src/ui/panel/panel-agent-activity.js';

afterEach(() => {
    delete globalThis.document;
    delete globalThis.toastr;
});

function controls() {
    const handlers = {};
    const back = { disabled: false, addEventListener: (name, fn) => { handlers.back = fn; } };
    const forward = { disabled: false, addEventListener: (name, fn) => { handlers.forward = fn; } };
    const label = { textContent: '', title: '', classList: { remove: vi.fn() } };
    return { handlers, back, forward, label };
}

function wire(history, options = {}) {
    const ui = controls();
    const captureRouterLoreState = vi.fn().mockResolvedValue({ history });
    const rollbackRouterPass = vi.fn().mockResolvedValue(true);
    const reapplyRouterPass = vi.fn().mockResolvedValue(true);
    const refreshManifest = vi.fn().mockResolvedValue(undefined);
    globalThis.document = { addEventListener: vi.fn() };
    globalThis.toastr = { error: vi.fn() };
    const activity = wireAgentActivity({
        agentPanel: { querySelector: selector => ({
            '#rt-agent-nav-back': ui.back,
            '#rt-agent-nav-fwd': ui.forward,
            '#rt-agent-nav-label': ui.label,
        }[selector] || null) },
        captureRouterLoreState,
        getChat: () => [],
        readActivity: () => ({}),
        reapplyRouterPass,
        refreshManifest,
        rollbackRouterPass,
        ...options,
    });
    return { ...ui, activity, captureRouterLoreState, rollbackRouterPass, reapplyRouterPass, refreshManifest };
}

describe('database-owned Lorebook Agent history controls', () => {
    it('does not turn a lore lifecycle notification into a whole-settings write', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-agent-activity.js', import.meta.url), 'utf8');
        expect(source).not.toContain('saveSettings');
        expect(source).not.toContain('getSettings');
        expect(source).not.toContain('runtimeState');
    });

    it('wires lifecycle listeners even without optional controls', () => {
        globalThis.document = { addEventListener: vi.fn() };
        const activity = wireAgentActivity({
            agentPanel: { querySelector: () => null },
            captureRouterLoreState: vi.fn().mockResolvedValue({ history: [] }),
            getChat: () => [],
            readActivity: () => ({}),
            reapplyRouterPass: vi.fn(), refreshManifest: vi.fn(), rollbackRouterPass: vi.fn(),
        });
        expect(typeof activity.syncAgentNav).toBe('function');
        expect(globalThis.document.addEventListener).toHaveBeenCalledWith('rt_lore_agent_updated', expect.any(Function));
    });

    it('counts the Lorebook Agent countdown from the server watermark and redraws on refresh', () => {
        const listeners = {};
        globalThis.document = { addEventListener: (name, fn) => { listeners[name] = fn; } };
        const lastRun = { textContent: '' };
        const chat = [{ is_user: true }, { is_user: false }];
        const settings = { routerRunEvery: 2, routerLastRunChatLength: 2, routerLastRunAt: Date.now(), mapUpdaterEnabled: false };
        wireAgentActivity({
            agentPanel: { querySelector: selector => (selector === '#rt-agent-last-run' ? lastRun : null) },
            captureRouterLoreState: vi.fn().mockResolvedValue({ history: [] }),
            getChat: () => chat,
            readActivity: () => settings,
            reapplyRouterPass: vi.fn(), refreshManifest: vi.fn(), rollbackRouterPass: vi.fn(),
        });
        expect(lastRun.textContent).toBe('Last run: just now · Next in: 2 msgs');
        chat.push({ is_user: true }, { is_user: false });
        listeners.rt_generation_tick();
        expect(lastRun.textContent).toBe('Last run: just now · Next in: 1 msg');
    });

    it('undoes and redoes through database history without snapshot arguments', async () => {
        const undo = wire([{ applied: true }]);
        await vi.waitFor(() => expect(undo.back.disabled).toBe(false));
        await undo.handlers.back();
        expect(undo.rollbackRouterPass).toHaveBeenCalledWith();
        expect(undo.refreshManifest).toHaveBeenCalledWith('rollback');

        const redo = wire([{ applied: false }]);
        await vi.waitFor(() => expect(redo.forward.disabled).toBe(false));
        await redo.handlers.forward();
        expect(redo.reapplyRouterPass).toHaveBeenCalledWith();
        expect(redo.refreshManifest).toHaveBeenCalledWith('redo');
    });

    it('re-reads history when a chat loads or a server pass changes lore', async () => {
        const listeners = {};
        const ui = controls();
        globalThis.document = { addEventListener: (name, fn) => { listeners[name] = fn; } };
        globalThis.toastr = { error: vi.fn() };
        const captureRouterLoreState = vi.fn()
            .mockResolvedValueOnce({ history: [] })
            .mockResolvedValueOnce({ history: [{ applied: true }] });
        wireAgentActivity({
            agentPanel: { querySelector: selector => ({
                '#rt-agent-nav-back': ui.back, '#rt-agent-nav-fwd': ui.forward, '#rt-agent-nav-label': ui.label,
            }[selector] || null) },
            captureRouterLoreState,
            getChat: () => [],
            readActivity: () => ({}),
            reapplyRouterPass: vi.fn(), refreshManifest: vi.fn(), rollbackRouterPass: vi.fn(),
        });
        await vi.waitFor(() => expect(ui.back.disabled).toBe(true));
        listeners.rt_lore_history_changed();
        await vi.waitFor(() => expect(ui.back.disabled).toBe(false));
        expect(ui.forward.disabled).toBe(true);
    });

    it('ignores a stale history response that resolves after a newer one', async () => {
        const listeners = {};
        const ui = controls();
        globalThis.document = { addEventListener: (name, fn) => { listeners[name] = fn; } };
        globalThis.toastr = { error: vi.fn() };
        let resolveStartup;
        const captureRouterLoreState = vi.fn()
            .mockReturnValueOnce(new Promise(resolve => { resolveStartup = resolve; }))
            .mockResolvedValueOnce({ history: [{ applied: true }] });
        wireAgentActivity({
            agentPanel: { querySelector: selector => ({
                '#rt-agent-nav-back': ui.back, '#rt-agent-nav-fwd': ui.forward, '#rt-agent-nav-label': ui.label,
            }[selector] || null) },
            captureRouterLoreState,
            getChat: () => [],
            readActivity: () => ({}),
            reapplyRouterPass: vi.fn(), refreshManifest: vi.fn(), rollbackRouterPass: vi.fn(),
        });
        listeners.rt_lore_history_changed();
        await vi.waitFor(() => expect(ui.back.disabled).toBe(false));
        resolveStartup({ history: [] });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(ui.back.disabled).toBe(false);
    });

    it('disables both controls when the database has no history', async () => {
        const ui = wire([]);
        await vi.waitFor(() => expect(ui.captureRouterLoreState).toHaveBeenCalled());
        expect(ui.back.disabled).toBe(true);
        expect(ui.forward.disabled).toBe(true);
    });

    it('does not publish history from a previous view even without a second history request', async () => {
        const view = new AbortController(); let resolve;
        const ui = wire([], { getViewSignal: () => view.signal,
            captureRouterLoreState: () => new Promise(done => { resolve = done; }) });
        view.abort(); resolve({ history: [{ applied: true }] });
        await new Promise(done => setTimeout(done, 0));
        expect(ui.back.disabled).toBe(true);
    });

    it('serializes history clicks even if a lifecycle refresh re-enables history', async () => {
        let resolve; const mutate = vi.fn(() => new Promise(done => { resolve = done; }));
        const ui = wire([{ applied: true }], { rollbackRouterPass: mutate });
        await vi.waitFor(() => expect(ui.back.disabled).toBe(false));
        const first = ui.handlers.back(); ui.activity.syncAgentNav();
        await new Promise(done => setTimeout(done, 0));
        expect(ui.back.disabled).toBe(true); await ui.handlers.back();
        expect(mutate).toHaveBeenCalledTimes(1); resolve(true); await first;
    });

    it('handles a failed redo and restores controls without an unhandled rejection', async () => {
        const ui = wire([{ applied: false }], { reapplyRouterPass: vi.fn().mockRejectedValue(new Error('Conflict')) });
        await vi.waitFor(() => expect(ui.forward.disabled).toBe(false));
        await ui.handlers.forward();
        await vi.waitFor(() => expect(ui.forward.disabled).toBe(false));
        expect(toastr.error).toHaveBeenCalledWith('Lorebook redo failed.', 'Lorebook Agent');
    });

    it('does not refresh or toast into a different chat after a history mutation', async () => {
        const view = new AbortController(); let resolve;
        const ui = wire([{ applied: true }], { getViewSignal: () => view.signal,
            rollbackRouterPass: () => new Promise(done => { resolve = done; }) });
        await vi.waitFor(() => expect(ui.back.disabled).toBe(false));
        const pending = ui.handlers.back(); view.abort(); resolve(false); await pending;
        expect(ui.refreshManifest).not.toHaveBeenCalled(); expect(toastr.error).not.toHaveBeenCalled();
    });

    it('unlocks the new view history after an old view mutation finishes', async () => {
        let view = new AbortController(), resolve;
        const ui = wire([{ applied: true }], { getViewSignal: () => view.signal,
            rollbackRouterPass: () => new Promise(done => { resolve = done; }) });
        await vi.waitFor(() => expect(ui.back.disabled).toBe(false));
        const pending = ui.handlers.back(); view.abort(); view = new AbortController();
        ui.activity.syncAgentNav(); await new Promise(done => setTimeout(done, 0));
        expect(ui.back.disabled).toBe(true);
        resolve(true); await pending;
        expect(ui.back.disabled).toBe(false); expect(ui.refreshManifest).not.toHaveBeenCalled();
    });

    it('always clears refresh spinning and reports failure once', async () => {
        let click; const spin = { add: vi.fn(), remove: vi.fn() };
        const refresh = { disabled: false, querySelector: () => ({ classList: spin }),
            addEventListener: (_event, handler) => { click = handler; } };
        globalThis.document = { addEventListener: vi.fn() }; globalThis.toastr = { error: vi.fn() };
        const refreshManifest = vi.fn();
        wireAgentActivity({ agentPanel: { querySelector: selector => selector === '#rt-agent-keys-refresh' ? refresh : null },
            captureRouterLoreState: async () => ({ history: [] }), readActivity: () => null, getChat: () => [],
            renderRouter: vi.fn().mockRejectedValue(new Error('Read failed')), refreshManifest });
        await click({ stopPropagation() {} });
        expect(refresh.disabled).toBe(false); expect(spin.remove).toHaveBeenCalledWith('fa-spin');
        expect(refreshManifest).not.toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith('Lorebook refresh failed.', 'Lorebook Agent');
    });
});

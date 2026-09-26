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

function wire(history) {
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
        getSettings: () => ({}),
        reapplyRouterPass,
        refreshManifest,
        rollbackRouterPass,
    });
    return { ...ui, activity, captureRouterLoreState, rollbackRouterPass, reapplyRouterPass, refreshManifest };
}

describe('database-owned Lorebook Agent history controls', () => {
    it('does not turn a lore lifecycle notification into a whole-settings write', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-agent-activity.js', import.meta.url), 'utf8');
        expect(source).not.toContain('saveSettings');
    });

    it('wires lifecycle listeners even without optional controls', () => {
        globalThis.document = { addEventListener: vi.fn() };
        const activity = wireAgentActivity({
            agentPanel: { querySelector: () => null },
            captureRouterLoreState: vi.fn().mockResolvedValue({ history: [] }),
            getChat: () => [],
            getSettings: () => ({}),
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
            getSettings: () => settings,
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
            getSettings: () => ({}),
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
            getSettings: () => ({}),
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
});

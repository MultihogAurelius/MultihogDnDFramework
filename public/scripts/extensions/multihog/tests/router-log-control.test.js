import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { bindRouterLogClear } from '../src/ui/panel/router-log-control.js';

function fixture() {
    let click;
    const button = { disabled: false, addEventListener: (_event, handler) => { click = handler; } };
    const view = Object.freeze({});
    const dependencies = { button, inspect: vi.fn(async () => view), mutate: vi.fn(async () => ({})),
        renderRouter: vi.fn(async () => ({ ok: true })), isCurrent: vi.fn(() => true), reportError: vi.fn(), error: vi.fn() };
    bindRouterLogClear(dependencies);
    return { ...dependencies, view, click: () => click() };
}
describe('acknowledged lore log clear control', () => {
    it('waits for acknowledgement, blocks duplicate clicks and never saves the panel settings snapshot', async () => {
        const f = fixture(); let finish;
        f.mutate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.click(); await vi.waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
        await f.click(); expect(f.button.disabled).toBe(true); expect(f.renderRouter).not.toHaveBeenCalled();
        expect(f.mutate).toHaveBeenCalledWith(f.view, { action: 'clear-log' }); finish({}); await pending;
        expect(f.renderRouter).toHaveBeenCalledOnce(); expect(f.button.disabled).toBe(false);
        const source = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
        expect(source).not.toContain('persistLorebookScopeState'); expect(source).not.toContain('s.routerLog = []');
    });
    it('reports failure without refreshing, and restores the control for an idempotent retry', async () => {
        const f = fixture(); f.mutate.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        await f.click(); expect(f.error).toHaveBeenCalledWith('Lost acknowledgement'); expect(f.renderRouter).not.toHaveBeenCalled();
        expect(f.button.disabled).toBe(false); await f.click(); expect(f.renderRouter).toHaveBeenCalledOnce();
    });
    it('does not refresh or show an error for a detached view', async () => {
        const f = fixture(); f.isCurrent.mockReturnValue(false); await f.click();
        expect(f.renderRouter).not.toHaveBeenCalled(); expect(f.error).not.toHaveBeenCalled();
        f.inspect.mockRejectedValueOnce(Object.assign(new Error('Navigation'), { code: 'CHAT_CHANGED' }));
        await f.click(); expect(f.error).not.toHaveBeenCalled();
    });
    it('reports typed refresh failure and rejects a clear with no loaded campaign', async () => {
        const f = fixture(); f.renderRouter.mockResolvedValueOnce({ ok: false, error: new Error('View unavailable') });
        await f.click(); expect(f.error).toHaveBeenCalledWith('View unavailable');
        f.inspect.mockResolvedValueOnce(null); await f.click();
        expect(f.error).toHaveBeenLastCalledWith('Open a campaign before clearing its lore log.');
        expect(f.mutate).toHaveBeenCalledOnce();
    });
});

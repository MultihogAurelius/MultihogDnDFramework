import { expect, it, vi } from 'vitest';
vi.mock('../src/ui/panel/panel-router-view.js', () => ({ createRouterViewRenderer: vi.fn() }));
vi.mock('../memo-processor.js', () => ({ escapeHtml: vi.fn(), extractCurrentTimeStr: vi.fn(), parseInWorldTime: vi.fn() }));
vi.mock('../../../multihog/campaign-time.js', () => ({ formatCurrentCampaignTime: vi.fn() }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestNow: vi.fn() }));
vi.mock('../src/ui/panel/panel-scene-view.js', () => ({ refreshImmersionView: vi.fn() }));
import { createActiveLoreView } from '../../../multihog/active-lore-view.js';

it('retains one inspected renderer per mounted panel across refreshes', async () => {
    const panel = {}, render = vi.fn(async () => ({ ok: true })), createRenderer = vi.fn(() => render);
    const refresh = createActiveLoreView({ readPanel: () => panel, createRenderer });
    await refresh(); await refresh();
    expect(createRenderer).toHaveBeenCalledOnce(); expect(createRenderer).toHaveBeenCalledWith(panel);
    expect(render).toHaveBeenCalledTimes(2);
});
it('does no work without a connected mount and gives replacements independent owners', async () => {
    let panel = null;
    const createRenderer = vi.fn(node => async () => ({ node }));
    const refresh = createActiveLoreView({ readPanel: () => panel, createRenderer });
    expect(await refresh()).toEqual({ ok: true, detached: true });
    panel = { isConnected: false }; await refresh(); expect(createRenderer).not.toHaveBeenCalled();
    const original = panel = { isConnected: true }; expect((await refresh()).node).toBe(original);
    const replacement = panel = { isConnected: true }; expect((await refresh()).node).toBe(replacement);
    expect(createRenderer).toHaveBeenCalledTimes(2);
});

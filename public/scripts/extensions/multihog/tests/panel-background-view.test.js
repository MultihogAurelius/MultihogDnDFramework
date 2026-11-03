import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ read: vi.fn(), tracker: { owner: 'tracker' }, agent: { owner: 'agent' } }));
vi.mock('../src/features/panel-background-controller.js', () => ({ createPanelBackgroundController: vi.fn() }));
vi.mock('../src/ui/panel/panel-appearance.js', () => ({
    readPanelAppearance: state.read, PANEL_BG_TRACKER_KEYS: state.tracker, PANEL_BG_AGENT_KEYS: state.agent,
    getPanelBgConfig: (value, keys) => value[keys.owner], applyPanelBackgroundToDom: vi.fn(),
}));
import { refreshPanelBackgroundControls } from '../src/ui/panel/panel-background-controls.js';
beforeEach(() => vi.clearAllMocks());
it('does not read configuration before background fields mount', () => {
    refreshPanelBackgroundControls({ getElementById: () => null }); expect(state.read).not.toHaveBeenCalled();
});
it('refreshes both background groups from one acknowledged view and keeps inline images out of URL fields', () => {
    const nodes = new Map();
    for (const prefix of ['rpg_tracker_panel_bg', 'rpg_agent_panel_bg']) {
        for (const field of ['preview', 'night_preview', 'overlay', 'overlay_val', 'url']) nodes.set(`${prefix}_${field}`, { style: {} });
    }
    state.read.mockReturnValue({ value: { tracker: { daySrc: 'https://example.test/day.png', nightSrc: '', strength: .4 },
        agent: { daySrc: 'data:image/png;base64,example', nightSrc: 'https://example.test/night.png', strength: .75 } } });
    refreshPanelBackgroundControls({ getElementById: id => nodes.get(id) });
    expect(state.read).toHaveBeenCalledOnce();
    expect(nodes.get('rpg_tracker_panel_bg_url').value).toBe('https://example.test/day.png');
    expect(nodes.get('rpg_agent_panel_bg_url').value).toBe('');
    expect(nodes.get('rpg_tracker_panel_bg_overlay').value).toBe('40');
    expect(nodes.get('rpg_agent_panel_bg_overlay_val').textContent).toBe('75%');
    expect(nodes.get('rpg_tracker_panel_bg_night_preview').style.backgroundImage).toBe('none');
});

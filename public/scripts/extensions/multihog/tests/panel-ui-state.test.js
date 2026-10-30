import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPanelUiState, PANEL_UI_DEFINITIONS } from '../../../multihog/panel-ui-state.js';
import { BROWSER_UI_STATE_KEYS } from '../../../multihog/schema-registry.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';
import { buildDefaultSettings } from '../src/state/defaults.js';

function fixture(initial = {}) {
    const values = new Map(Object.entries(initial));
    const storage = { getItem: vi.fn(key => values.get(key) ?? null), setItem: vi.fn((key, value) => values.set(key, value)) };
    return { values, storage, owner: createPanelUiState({ storage: () => storage }) };
}
it('owns exactly the registered UI preferences, keeping panel content mode in its separate UI owner', () => {
    expect(Object.keys(PANEL_UI_DEFINITIONS).sort()).toEqual(BROWSER_UI_STATE_KEYS.filter(key => key !== 'trackerContentMode').sort());
    const f = fixture(), view = f.owner.snapshot(); expect(Object.isFrozen(view)).toBe(true);
    expect(view).toMatchObject({ trackerCollapsed: false, agentCollapsed: false, agentSettingsOpen: true,
        agentModulesOpen: true, agentConsoleOpen: true, renderedViewActive: true, agentTerminalTab: 'lorebook_agent' });
    expect(f.storage.setItem).not.toHaveBeenCalled();
});
it('reads preserved preferences, validates malformed values without rewriting and observes storage clears', () => {
    const f = fixture({ rpg_tracker_collapsed: 'true', rpg_tracker_agent_settings_open: 'false',
        rpg_tracker_agent_terminal_tab: 'map_evolution', rpg_tracker_rendered_view_active: 'invalid' });
    expect(f.owner.read('trackerCollapsed')).toBe(true); expect(f.owner.read('agentSettingsOpen')).toBe(false);
    expect(f.owner.read('agentTerminalTab')).toBe('map_evolution'); expect(f.owner.read('renderedViewActive')).toBe(true);
    f.values.set('rpg_tracker_agent_terminal_tab', 'foreign'); expect(f.owner.read('agentTerminalTab')).toBe('lorebook_agent');
    expect(f.storage.setItem).not.toHaveBeenCalled();
    f.owner.set('trackerCollapsed', true); f.values.clear(); expect(f.owner.read('trackerCollapsed')).toBe(false);
});
it('toggles and terminal selections persist only their exact UI key and survive a new owner', () => {
    const f = fixture(); expect(f.owner.toggle('agentWorldOpen')).toBe(true);
    f.owner.set('agentTerminalTab', 'map_architect'); expect(f.storage.setItem.mock.calls).toEqual([
        ['rpg_tracker_agent_world_open', 'true'], ['rpg_tracker_agent_terminal_tab', 'map_architect'],
    ]);
    const reopened = createPanelUiState({ storage: () => f.storage });
    expect(reopened.read('agentWorldOpen')).toBe(true); expect(reopened.read('agentTerminalTab')).toBe('map_architect');
    expect(reopened.toggle('agentWorldOpen')).toBe(false);
});
it('rejects non-UI keys, payloads and invalid values before writing', () => {
    const f = fixture();
    for (const key of ['currentMemo', 'prompt', 'routerModules', 'transcript', '__proto__']) {
        expect(() => f.owner.set(key, 'campaign data')).toThrow('Unknown'); expect(() => f.owner.read(key)).toThrow('Unknown');
    }
    for (const [key, value] of [['trackerCollapsed', {}], ['renderedViewActive', 'true'], ['agentTerminalTab', 'unknown'], ['agentTerminalTab', { message: 'data' }]]) {
        expect(() => f.owner.set(key, value)).toThrow('Invalid');
    }
    expect(() => f.owner.toggle('agentTerminalTab')).toThrow('Only boolean'); expect(f.storage.setItem).not.toHaveBeenCalled();
});
it('keeps UI functional when reads or writes are denied, without a database or recovery fallback', () => {
    const denied = createPanelUiState({ storage: () => { throw new Error('Denied'); } });
    expect(denied.toggle('trackerCollapsed')).toBe(true); expect(denied.read('trackerCollapsed')).toBe(true);
    expect(denied.toggle('trackerCollapsed')).toBe(false);
    const f = fixture({ rpg_tracker_agent_world_open: 'false' });
    f.storage.setItem.mockImplementationOnce(() => { throw new Error('Quota exceeded'); });
    expect(f.owner.toggle('agentWorldOpen')).toBe(true); expect(f.owner.read('agentWorldOpen')).toBe(true);
    expect(f.owner.toggle('agentWorldOpen')).toBe(false); expect(f.values.get('rpg_tracker_agent_world_open')).toBe('false');
});
it('hydration and factory configuration contain no UI mirrors or browser-storage access', () => {
    const view = { ...Object.fromEntries(Object.keys(PANEL_UI_DEFINITIONS).map(key => [key, 'untrusted mirror'])), currentMemo: 'Keep memo' };
    const read = vi.spyOn(localStorage, 'getItem'), write = vi.spyOn(localStorage, 'setItem');
    try {
        hydrateRuntimeView(view, { browserUi: true });
        for (const key of Object.keys(PANEL_UI_DEFINITIONS)) { expect(view).not.toHaveProperty(key); expect(buildDefaultSettings()).not.toHaveProperty(key); }
        expect(view.currentMemo).toBe('Keep memo'); expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    } finally { read.mockRestore(); write.mockRestore(); }
});
it('markup and controls use the UI owner and have no shared Raw/Rendered runtime flag or colliding manifest timer', () => {
    const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
    const markup = read('../src/ui/panel/panel-markup.js'), panel = read('../src/ui/panel/panel-builder.js'), entry = read('../index.js');
    for (const key of Object.keys(PANEL_UI_DEFINITIONS)) expect(markup).not.toContain(`settings.${key}`);
    expect(panel).toContain('readPanelUiState()'); expect(panel).toContain("setPanelUi('agentTerminalTab', nextTab)");
    expect(panel).not.toContain('runtimeState.renderedViewActive'); expect(entry).not.toContain('runtimeState.renderedViewActive');
    expect(panel).not.toContain("console.time('[RPG Tracker] getLorebookManifest')");
    expect(read('../src/state/state-hydration.js')).not.toContain('localStorage');
});

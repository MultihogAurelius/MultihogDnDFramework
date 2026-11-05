import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ Popup: vi.fn() }));
vi.mock('../../../multihog/native-schedule-controls.js', () => ({ refreshNativeScheduleControls: vi.fn() }));
const state = vi.hoisted(() => ({ value: {}, editors: new Map(), hooks: new Map() }));
vi.mock('../../../multihog/world-panel-state.js', () => ({
    readWorldPanelState: () => state.value,
    createWorldPanelEditor: (component, hooks) => { state.hooks.set(component, hooks); return state.editors.get(component); },
}));
import { wireAgentWorldProgression } from '../src/ui/panel/panel-world-progression.js';

class Control extends EventTarget { value = ''; disabled = false; style = {}; textContent = ''; }
beforeEach(() => {
    state.value = { available: true, worldProgressionEnabled: false, worldProgressionIntervalHours: 24,
        worldProgressionLocationsPerReport: 3, currentMemo: '', worldProgressionLastFiredPeriodLabel: '' };
    state.editors.clear(); state.hooks.clear();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('$', () => ({ prop: vi.fn(), val: vi.fn() }));
    vi.stubGlobal('toastr', { info: vi.fn(), error: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());
function fixture() {
    const controls = Object.fromEntries(['enabled-badge', 'interval', 'locations', 'reset-timeline', 'last-fired', 'next-fire', 'drawer', 'toggle-icon']
        .map(key => [`#rt-agent-world-${key}`, new Control()]));
    const panel = { querySelector: key => controls[key] || null };
    const result = wireAgentWorldProgression({ agentPanel: panel, parseInWorldTime: () => -1, formatInWorldTime: String, extractCurrentTimeStr: String });
    return { controls, result };
}
it('waits for toggle acknowledgement, blocks overlapping clicks and does not optimistically change the badge', async () => {
    let finish;
    const save = vi.fn(() => new Promise(resolve => { finish = () => {
        state.value.worldProgressionEnabled = true; state.hooks.get('global-config').onSaved(); resolve();
    }; }));
    state.editors.set('global-config', { isCurrent: () => true, hasPending: () => false, save });
    const { controls, result } = fixture(); result.updateStatus();
    const badge = controls['#rt-agent-world-enabled-badge']; badge.dispatchEvent(new Event('click')); badge.dispatchEvent(new Event('click'));
    expect(save).toHaveBeenCalledExactlyOnceWith({ worldProgressionEnabled: true }); expect(badge.textContent).toBe('OFF');
    expect(badge.disabled).toBe(true); finish();
    await vi.waitFor(() => expect(badge.disabled).toBe(false)); expect(badge.textContent).toBe('ON');
});
it('stages interval and location edits in their separate owning controllers', () => {
    const globalStage = vi.fn(), campaignStage = vi.fn();
    state.editors.set('global-config', { isCurrent: () => true, stage: globalStage });
    state.editors.set('campaign-config', { isCurrent: () => true, stage: campaignStage });
    const { controls } = fixture();
    const interval = controls['#rt-agent-world-interval']; interval.value = '48'; interval.dispatchEvent(new Event('input'));
    const locations = controls['#rt-agent-world-locations']; locations.value = '99'; locations.dispatchEvent(new Event('change'));
    expect(globalStage).toHaveBeenCalledWith({ worldProgressionIntervalHours: 48 });
    expect(campaignStage).toHaveBeenCalledWith({ worldProgressionLocationsPerReport: 12 });
});
it('paints browser-local drawer state on rebuild without creating a persistence writer', () => {
    localStorage.getItem = () => 'true';
    const { controls } = fixture();
    expect(controls['#rt-agent-world-drawer'].style.display).toBe('block');
    expect(controls['#rt-agent-world-toggle-icon'].className).toContain('chevron-down');
    expect(state.hooks.size).toBe(0);
});
it('does not announce a successful timeline reset after its write fails', async () => {
    const save = vi.fn(async () => { throw new Error('conflict'); });
    state.editors.set('scheduler', { isCurrent: () => true, save });
    const { controls } = fixture(); const reset = controls['#rt-agent-world-reset-timeline'];
    reset.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(reset.disabled).toBe(false));
    expect(save).toHaveBeenCalledWith({ worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '', worldProgressionNextDueAtMinutes: -1 });
    expect(toastr.info).not.toHaveBeenCalled();
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../../../multihog/native-schedule-controls.js', () => ({ refreshNativeScheduleControls: vi.fn() }));
const mocks = vi.hoisted(() => ({ state: {}, identity: {}, fence: null, hooks: new Map(), editors: new Map(), flush: vi.fn(), run: vi.fn() }));
vi.mock('../../../multihog/evolution-panel-state.js', () => ({ readEvolutionPanelState: () => mocks.state,
    createEvolutionPanelEditor: (component, hooks) => { mocks.hooks.set(component, hooks); return mocks.editors.get(component); } }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: (...args) => mocks.flush(...args) }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => mocks.identity, getChatViewSignal: () => mocks.fence.signal }));
vi.mock('../../../chat-submission-service.js', () => ({ isUpdaterTaskRunning: () => false, isLorebookTaskRunning: () => false }));
vi.mock('../map-evolution.js', () => ({ isMapEvolutionRunning: () => false, runMapEvolutionPass: (...args) => mocks.run(...args) }));
import { wireAgentMapEvolution } from '../src/ui/panel/panel-map-evolution.js';

class Control extends EventTarget { value = ''; checked = false; disabled = false; style = {}; textContent = ''; }
beforeEach(() => {
    mocks.state = { available: true, mapEvolutionEnabled: true, mapEvolutionIntervalHours: 8, mapEvolutionOnSiteIntervalHours: 1,
        mapEvolutionOnSiteIntervalMinutes: 0, mapEvolutionTickScope: 'all', mapEvolutionTickCount: 2, mapEvolutionTickRandomize: true,
        mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {}, mapEvolutionIntervalHoursBySite: {}, currentMemo: '' };
    mocks.identity = { state: 'loaded', chatId: 'a' }; mocks.fence = new AbortController(); mocks.editors.clear(); mocks.hooks.clear();
    mocks.flush.mockReset().mockResolvedValue(); mocks.run.mockReset().mockResolvedValue({ ok: true, applied: 1 });
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    vi.stubGlobal('$', () => ({ prop: vi.fn(), val: vi.fn(), toggle: vi.fn() }));
    vi.stubGlobal('toastr', { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());
function fixture() {
    const controls = Object.fromEntries(['enabled-badge', 'interval', 'onsite-interval', 'onsite-minutes', 'tick-scope', 'tick-count',
        'tick-randomize', 'reset-timeline', 'last-fired', 'next-fire', 'fire-now', 'drawer', 'toggle-icon', 'n-row', 'selected-hint']
        .map(key => [`#rt-agent-map-evo-${key}`, new Control()]));
    const panel = { querySelector: key => controls[key] || null };
    const result = wireAgentMapEvolution({ agentPanel: panel, parseInWorldTime: () => -1, formatInWorldTime: String, extractCurrentTimeStr: String });
    return { controls, result };
}
it('waits for enable acknowledgement and blocks duplicate clicks without changing the badge optimistically', async () => {
    let finish;
    const save = vi.fn(() => new Promise(resolve => { finish = () => {
        mocks.state.mapEvolutionEnabled = false; mocks.hooks.get('global-config').onSaved(); resolve();
    }; }));
    mocks.editors.set('global-config', { isCurrent: () => true, hasPending: () => false, save });
    const { controls, result } = fixture(); result.updateStatus();
    const badge = controls['#rt-agent-map-evo-enabled-badge']; badge.dispatchEvent(new Event('click')); badge.dispatchEvent(new Event('click'));
    expect(save).toHaveBeenCalledExactlyOnceWith({ mapEvolutionEnabled: false }); expect(badge.textContent).toBe('ON');
    expect(badge.disabled).toBe(true); finish(); await vi.waitFor(() => expect(badge.disabled).toBe(false)); expect(badge.textContent).toBe('OFF');
});
it('routes global intervals and campaign tick policy separately and does not clobber an unfocused pending input', () => {
    const globalStage = vi.fn(), schedulerStage = vi.fn();
    mocks.editors.set('global-config', { isCurrent: () => true, hasPending: key => key === 'mapEvolutionIntervalHours', stage: globalStage });
    mocks.editors.set('scheduler', { isCurrent: () => true, hasPending: () => false, stage: schedulerStage });
    const { controls, result } = fixture(); const interval = controls['#rt-agent-map-evo-interval'];
    interval.value = '12'; interval.dispatchEvent(new Event('input')); result.updateStatus();
    expect(interval.value).toBe('12'); expect(globalStage).toHaveBeenCalledWith({ mapEvolutionIntervalHours: 12 });
    const scope = controls['#rt-agent-map-evo-tick-scope']; scope.value = 'selected'; scope.dispatchEvent(new Event('change'));
    const count = controls['#rt-agent-map-evo-tick-count']; count.value = '0'; count.dispatchEvent(new Event('input'));
    expect(schedulerStage).toHaveBeenCalledWith({ mapEvolutionTickScope: 'selected' });
    expect(schedulerStage).toHaveBeenCalledWith({ mapEvolutionTickCount: 0 });
});
it('does not report a successful reset after a failed owning scheduler write', async () => {
    const save = vi.fn(async () => { throw new Error('conflict'); });
    mocks.editors.set('scheduler', { isCurrent: () => true, hasPending: () => false, save });
    const { controls } = fixture(); const reset = controls['#rt-agent-map-evo-reset-timeline']; reset.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(reset.disabled).toBe(false));
    expect(save).toHaveBeenCalledWith({ mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {} }); expect(toastr.info).not.toHaveBeenCalled();
});
it('drains preferences before dispatch and cannot redirect a run across navigation during that drain', async () => {
    let release; mocks.flush.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const { controls } = fixture(); const fire = controls['#rt-agent-map-evo-fire-now']; fire.dispatchEvent(new Event('click'));
    expect(mocks.flush).toHaveBeenCalledOnce(); expect(mocks.run).not.toHaveBeenCalled();
    mocks.fence.abort(); mocks.identity = { state: 'loaded', chatId: 'b' }; release();
    await vi.waitFor(() => expect(fire.disabled).toBe(false)); expect(mocks.run).not.toHaveBeenCalled();
});
it('does not publish late job results into a different chat, and a failed drain prevents dispatch', async () => {
    let finish; mocks.run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { controls } = fixture(); const fire = controls['#rt-agent-map-evo-fire-now']; fire.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce());
    mocks.fence.abort(); finish({ ok: true, applied: 1 }); await vi.waitFor(() => expect(fire.disabled).toBe(false));
    expect(toastr.success).not.toHaveBeenCalled();
    mocks.fence = new AbortController(); mocks.flush.mockRejectedValueOnce(new Error('Unacknowledged edit'));
    fire.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
    expect(mocks.run).toHaveBeenCalledOnce();
});
it('restores browser-local drawer state without a writer and contains no legacy settings path', () => {
    localStorage.getItem = () => 'true'; const { controls } = fixture();
    expect(controls['#rt-agent-map-evo-drawer'].style.display).toBe('block'); expect(mocks.hooks.size).toBe(0);
    const source = readFileSync(new URL('../src/ui/panel/panel-map-evolution.js', import.meta.url), 'utf8');
    expect(source).not.toContain('getSettings'); expect(source).not.toContain('saveSettingsFields');
    expect(source).not.toContain('applyMapEvolutionTickSettingsToUiRef');
});

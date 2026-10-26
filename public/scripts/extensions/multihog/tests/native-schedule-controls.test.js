import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindNativeScheduleControls, createNativeScheduleEditor, refreshNativeScheduleControls } from '../../../multihog/native-schedule-controls.js';
afterEach(() => vi.useRealTimers());
class Control extends EventTarget { value = ''; checked = false; disabled = false; style = {}; }
function fixture() {
    let target = { state: 'loaded', chatId: 'a' };
    const fence = new AbortController(), drains = new Set();
    const values = { 'global-config': { worldProgressionEnabled: false, worldProgressionIntervalHours: 24, mapEvolutionEnabled: true,
        mapEvolutionIntervalHours: 8, mapEvolutionOnSiteIntervalHours: 1, mapEvolutionOnSiteIntervalMinutes: 0 },
    'campaign-config': { worldProgressionLocationsPerReport: 3 }, scheduler: { mapEvolutionTickScope: 'all', mapEvolutionTickCount: 2,
        mapEvolutionTickRandomize: true, worldProgressionLastFiredAtMinutes: 90, worldProgressionLastFiredPeriodLabel: 'Day 1, 01:30',
        mapEvolutionLastFiredBySite: { 'LOC:1': 'Day 1, 01:30' } } };
    const revisions = { 'global-config': 3, 'campaign-config': 4, scheduler: 5 };
    const read = vi.fn(component => ({ component, scopeId: component === 'global-config' ? 'current' : target.chatId,
        revision: revisions[component], value: structuredClone(values[component]) }));
    const write = vi.fn(async (component, changes, options) => {
        expect(options.expectedRevision).toBe(revisions[component]);
        Object.assign(values[component], structuredClone(changes)); revisions[component]++;
        return read(component);
    });
    const nodes = new Map();
    for (const id of ['rpg_world_progression_enabled', 'rpg_world_progression_interval', 'rpg_world_progression_locations_per_report',
        'rpg_map_evolution_enabled', 'rpg_map_evolution_interval_hours', 'rpg_map_evolution_onsite_interval_hours', 'rpg_map_evolution_onsite_interval_minutes',
        'rpg_map_evolution_tick_scope', 'rpg_map_evolution_tick_count', 'rpg_map_evolution_tick_randomize',
        'rpg_world_progression_reset_timeline', 'rpg_map_evolution_reset_timeline', 'rpg_map_evolution_n_row', 'rpg_map_evolution_interval_selected_hint']) nodes.set('#' + id, new Control());
    const root = { querySelector: selector => nodes.get(selector) || null };
    const render = vi.fn(), report = vi.fn(), notify = vi.fn(), afterSaved = vi.fn(), createEditor = vi.fn((component, hooks) =>
        createNativeScheduleEditor(component, { ...hooks, identity: () => target, signal: () => fence.signal, read,
            global: (changes, options) => write('global-config', changes, options),
            campaign: (changes, options) => write(options.component, changes, options),
            register: drain => { drains.add(drain); return () => drains.delete(drain); } }));
    const options = { read, identity: () => target, signal: () => fence.signal, createEditor, render, report, notify, afterSaved };
    const binding = bindNativeScheduleControls(root, options);
    const input = (id, value, event = 'input') => { const node = nodes.get('#' + id); node.value = value; node.dispatchEvent(new Event(event)); return node; };
    return { root, options, binding, nodes, values, read, write, render, report, notify, drains, createEditor, input, afterSaved, fence,
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); },
        async flush() { for (const drain of [...drains]) await drain(); } };
}
describe('native owning schedule inputs', () => {
    it('initializes committed controls without writing or creating an editor', () => {
        const f = fixture(); expect(f.write).not.toHaveBeenCalled(); expect(f.createEditor).not.toHaveBeenCalled();
        expect(f.nodes.get('#rpg_world_progression_interval').value).toBe('24');
        expect(f.nodes.get('#rpg_map_evolution_enabled').checked).toBe(true);
    });
    it('coalesces World and Evolution global edits in one owning editor for 600ms', async () => {
        vi.useFakeTimers(); const f = fixture();
        f.input('rpg_world_progression_interval', '12'); f.input('rpg_map_evolution_interval_hours', '16');
        await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.createEditor).toHaveBeenCalledTimes(1);
        expect(f.write).toHaveBeenCalledWith('global-config', { worldProgressionIntervalHours: 12, mapEvolutionIntervalHours: 16 },
            expect.objectContaining({ expectedRevision: 3, mutationId: expect.any(String) }));
        expect(f.render).toHaveBeenCalledOnce(); expect(f.afterSaved).toHaveBeenCalledOnce();
    });
    it('does not overwrite an unfocused native draft when the agent panel refreshes acknowledged values', async () => {
        const f = fixture(); const node = f.input('rpg_world_progression_interval', '48');
        refreshNativeScheduleControls(f.root); expect(node.value).toBe('48'); expect(f.values['global-config'].worldProgressionIntervalHours).toBe(24);
        await f.flush(); expect(node.value).toBe('48'); expect(f.drains.size).toBe(0);
    });
    it('retains the exact failed envelope before newer drafts and reports an error only once', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost ack'));
        f.input('rpg_world_progression_interval', '12'); await expect(f.flush()).rejects.toThrow('lost ack');
        expect(f.render).not.toHaveBeenCalled(); f.input('rpg_map_evolution_interval_hours', '16'); await f.flush();
        expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]); expect(f.report).toHaveBeenCalledOnce();
        expect(f.write.mock.calls[2][1]).toEqual({ mapEvolutionIntervalHours: 16 });
    });
    it('commits tick mode/count/randomization only to the campaign scheduler', async () => {
        const f = fixture(); f.input('rpg_map_evolution_tick_count', '0'); await f.flush();
        expect(f.write.mock.calls[0]).toEqual(['scheduler', { mapEvolutionTickCount: 0 }, expect.objectContaining({ chatId: 'a', expectedRevision: 5 })]);
        const scope = f.input('rpg_map_evolution_tick_scope', 'count', 'change');
        await vi.waitFor(() => expect(scope.disabled).toBe(false)); expect(f.values.scheduler.mapEvolutionTickScope).toBe('count');
        expect(f.nodes.get('#rpg_map_evolution_interval_selected_hint').style.display).toBe('none');
        scope.value = 'selected'; scope.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(scope.disabled).toBe(false));
        expect(f.nodes.get('#rpg_map_evolution_interval_selected_hint').style.display).toBe('');
        const random = f.nodes.get('#rpg_map_evolution_tick_randomize'); random.checked = false; random.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(random.disabled).toBe(false)); expect(f.values.scheduler.mapEvolutionTickRandomize).toBe(false);
    });
    it('resets World timeline atomically and never announces a failed reset', async () => {
        const f = fixture(); const node = f.nodes.get('#rpg_world_progression_reset_timeline'); node.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith('World Progression'));
        expect(f.write.mock.calls[0][1]).toEqual({ worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '', worldProgressionNextDueAtMinutes: -1 });
        f.write.mockRejectedValueOnce(new Error('conflict')); const reset = f.nodes.get('#rpg_map_evolution_reset_timeline'); reset.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.notify).toHaveBeenCalledTimes(1);
        f.fence.abort();
    });
    it('blocks overlap, does not publish before acknowledgement and fences late results after navigation', async () => {
        const f = fixture(); let finish;
        f.write.mockImplementationOnce((component, changes, options) => new Promise(resolve => { finish = () => resolve({ component, scopeId: 'current', revision: options.expectedRevision + 1, value: changes }); }));
        const enabled = f.nodes.get('#rpg_world_progression_enabled'); enabled.checked = true;
        enabled.dispatchEvent(new Event('change')); enabled.dispatchEvent(new Event('change'));
        expect(f.write).toHaveBeenCalledTimes(1); expect(f.render).not.toHaveBeenCalled();
        f.navigate(); expect(enabled.disabled).toBe(false); finish(); await vi.waitFor(() => expect(enabled.disabled).toBe(false));
        expect(f.render).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled();
    });
    it('reuses bindings for the same settings DOM rather than installing duplicate handlers', async () => {
        const f = fixture(); expect(bindNativeScheduleControls(f.root, f.options)).toBe(f.binding);
        f.input('rpg_world_progression_interval', '48'); await f.flush(); expect(f.write).toHaveBeenCalledTimes(1);
    });
    it('reports a validation failure once and does not publish or dispatch the invalid mode', async () => {
        const f = fixture(); const node = f.input('rpg_map_evolution_tick_scope', 'invalid', 'change');
        await vi.waitFor(() => expect(node.disabled).toBe(false));
        expect(f.report).toHaveBeenCalledOnce(); expect(f.write).not.toHaveBeenCalled(); expect(f.render).not.toHaveBeenCalled();
    });
});

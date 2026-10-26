import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { memoScheduleMinutes, worldScheduleStatus, evolutionScheduleStatus,
    renderWorldScheduleStatus, renderEvolutionScheduleStatus, setScheduleControlBusy, holdScheduleControl } from '../../../multihog/schedule-status.js';

function root() {
    const entries = new Map();
    return { entries, querySelectorAll(selector) {
        if (!entries.has(selector)) entries.set(selector, [{ textContent: '', style: {}, disabled: false }, { textContent: '', style: {}, disabled: false }]);
        return entries.get(selector);
    } };
}
describe('committed schedule status rendering', () => {
    it('formats World first baselines and previous labels using explicit campaign time policy', () => {
        const state = { available: true, currentMemo: '[TIME]\nDay 1, 14:30\n[/TIME]', worldProgressionIntervalHours: 24, worldProgressionEnabled: true };
        expect(memoScheduleMinutes(state.currentMemo)).toBe(870);
        expect(worldScheduleStatus(state)).toEqual({ last: 'Never', next: 'Day 2, 02:30 PM', enabled: true });
        expect(worldScheduleStatus({ ...state, use24hTime: true, worldProgressionLastFiredPeriodLabel: 'Day 2, 08:00' }))
            .toEqual({ last: 'Day 2, 08:00', next: 'Day 3, 08:00', enabled: true });
        expect(worldScheduleStatus({ currentMemo: '', worldProgressionEnabled: false })).toEqual({ last: 'Never', next: '—', enabled: false });
    });
    it('shows an explicit World due time without changing factual Last Generated, including midnight', () => {
        const state = { worldProgressionEnabled: true, worldProgressionLastFiredPeriodLabel: 'Day 2, 08:00', use24hTime: true,
            worldProgressionIntervalHours: 24, worldProgressionNextDueAtMinutes: 0 };
        expect(worldScheduleStatus(state)).toEqual({ last: 'Day 2, 08:00', next: 'Day 1, 00:00', enabled: true });
        expect(worldScheduleStatus({ ...state, worldProgressionNextDueAtMinutes: -1 }).next).toBe('Day 3, 08:00');
    });
    it('uses compact site IDs, on-site intervals, overrides and explicit format flags for Evolution', () => {
        const state = { available: true, mapEvolutionEnabled: true, use24hTime: true, mapEvolutionLastFiredBySite: { 'LOC:1': 'Day 1, 01:00' },
            mapEvolutionLastSiteId: 'LOC:1', mapEvolutionIntervalHours: 8, mapEvolutionOnSiteIntervalHours: 0, mapEvolutionOnSiteIntervalMinutes: 30 };
        expect(evolutionScheduleStatus(state)).toEqual({ last: 'Day 1, 01:00', next: 'Day 1, 01:30', enabled: true });
        expect(evolutionScheduleStatus(state, 'LOC:2').next).toBe('Day 1, 09:00');
        expect(evolutionScheduleStatus({ ...state, mapEvolutionIntervalHoursBySite: { 'LOC:1': 2 } }).next).toBe('Day 1, 03:00');
        expect(evolutionScheduleStatus({ ...state, mapEvolutionOnSiteIntervalMinutes: 0 }).next).toBe('—');
    });
    it('updates all native and detached panel readouts from one view without touching form inputs', () => {
        const dom = root();
        renderWorldScheduleStatus(dom, { state: { available: true, worldProgressionEnabled: true } });
        for (const id of ['rpg_world_progression_last_fired', 'rpg_world_progression_last_report_val', 'rt-agent-world-last-fired']) {
            expect(dom.entries.get('#' + id).every(node => node.textContent === 'Never')).toBe(true);
        }
        expect(dom.entries.get('#rt-agent-world-enabled-badge')[0].style.cssText).toContain('#34a853');
        renderEvolutionScheduleStatus(dom, { state: { available: true, mapEvolutionEnabled: false } });
        expect(dom.entries.get('#rt-agent-map-evo-enabled-badge')[0].textContent).toBe('OFF');
        expect([...dom.entries.keys()].some(key => key.endsWith('-interval'))).toBe(false);
    });
    it('keeps an in-flight reset disabled through unrelated committed status refreshes', () => {
        const dom = root(), control = dom.querySelectorAll('#rt-agent-world-reset-timeline')[0];
        setScheduleControlBusy(control, true);
        renderWorldScheduleStatus(dom, { state: { available: true } }); expect(control.disabled).toBe(true);
        setScheduleControlBusy(control, false);
        renderWorldScheduleStatus(dom, { state: { available: false } }); expect(control.disabled).toBe(true);
        renderWorldScheduleStatus(dom, { state: { available: true } }); expect(control.disabled).toBe(false);
    });
    it('releases old-view controls on navigation without clearing a newer view owner on late completion', () => {
        const control = { disabled: false }, first = new AbortController(), second = new AbortController(), cleanups = [];
        const oldRelease = holdScheduleControl(control, first.signal, () => cleanups.push('old')); expect(control.disabled).toBe(true);
        first.abort(); expect(control.disabled).toBe(false);
        const newRelease = holdScheduleControl(control, second.signal); oldRelease(); expect(control.disabled).toBe(true);
        newRelease(); expect(control.disabled).toBe(false); expect(cleanups).toEqual(['old']);
    });
    it('removes installed schedule callback slots from every former production owner', () => {
        const names = ['updateAgentWorldStatusRef', 'updateAgentMapEvolutionStatusRef', 'updateWorldProgressionLastFiredDisplayRef', 'updateMapEvolutionScheduleDisplayRef'];
        for (const path of ['../index.js', '../src/app/runtime-state.js', '../src/features/chat/chat-state-loader.js',
            '../src/ui/panel/panel-world-progression.js', '../src/ui/panel/panel-map-evolution.js']) {
            const source = readFileSync(new URL(path, import.meta.url), 'utf8');
            for (const name of names) expect(source).not.toContain(name);
        }
        const source = readFileSync(new URL('../../../multihog/schedule-status.js', import.meta.url), 'utf8');
        expect(source).not.toContain('getSettings'); expect(source).not.toContain('runtimeState');
    });
});

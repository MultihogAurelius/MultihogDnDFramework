import { afterEach, expect, it, vi } from 'vitest';
import { createCalendarConfiguration } from '../../../multihog/calendar-configuration.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { CALENDAR_FIELDS, validCalendarValue, calendarFormatChange } from '../../../multihog/calendar-configuration-contract.js';
import { readFileSync } from 'node:fs';
afterEach(() => vi.useRealTimers());
class Control extends EventTarget {
    value = ''; checked = false; disabled = false; style = {}; dataset = {}; active = false;
    classList = { toggle: (_key, value) => { this.active = value; } };
}
function fixture() {
    vi.useFakeTimers();
    let target = { state: 'loaded', chatId: 'original' }, revision = 4, next = 0;
    const fence = new AbortController(), drains = new Set(), report = vi.fn();
    const value = { use24hTime: false, useDdMmYyFormat: false, initialDate: 'Day 1', initialTime: '08:00 AM' };
    const read = vi.fn(() => ({ scopeId: target.chatId, component: 'scheduler', revision, value: structuredClone(value) }));
    const write = vi.fn(async (values, options) => {
        expect(options.component).toBe('scheduler'); expect(options.chatId).toBe('original');
        Object.assign(value, values); revision++;
        return { scopeId: 'original', component: 'scheduler', revision, value: structuredClone(value) };
    });
    const service = createCalendarConfiguration({ read, identity: () => target, report,
        createEditor: options => createOwnedPreferenceEditor('scheduler', { label: 'Calendar', fields: { scheduler: CALENDAR_FIELDS }, valid: validCalendarValue },
            { ...options, read, identity: () => target, signal: () => fence.signal, campaign: write,
                mutationId: () => `calendar-${++next}`, register: drain => { drains.add(drain); return () => drains.delete(drain); } }) });
    const root = () => {
        const date = new Control(), time = new Control(), clock = new Control(), day = new Control();
        const nodes = new Map([['#rt-cr-start-date', [date]], ['#rt-cr-start-time', [time]], ['#rpg_time_24h_toggle', [clock]], ['#rpg_time_ddmmyy_toggle', [day]]]);
        const root = { querySelectorAll: key => nodes.get(key) || [] }; service.bind(root); return { root, date, time, clock, day };
    };
    return { service, root, value, write, read, report, drains, fence, navigate() { target = { state: 'loaded', chatId: 'other' }; fence.abort(); },
        async flush() { await Promise.all([...drains].map(drain => drain())); } };
}
it('two views share a 600ms scheduler-only anchor owner and update after acknowledgement', async () => {
    const f = fixture(), a = f.root(), b = f.root();
    a.time.value = '09:12 PM'; a.time.dispatchEvent(new Event('input'));
    f.service.refresh(); expect(a.time.value).toBe('09:12 PM'); expect(b.time.value).toBe('08:00 AM');
    await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.write).toHaveBeenCalledWith({ initialTime: '09:12 PM' }, expect.objectContaining({ expectedRevision: 4, chatId: 'original' }));
    expect(b.time.value).toBe('09:12 PM'); expect(f.drains.size).toBe(0);
});
it('format change drains pending anchor typing before deriving only the new format and anchor', async () => {
    const f = fixture(), a = f.root();
    a.time.value = '12:00 AM'; a.time.dispatchEvent(new Event('input'));
    a.clock.checked = true; a.clock.dispatchEvent(new Event('change'));
    await f.flush();
    expect(f.write.mock.calls.map(call => call[0])).toEqual([{ initialTime: '12:00 AM' }, { use24hTime: true, initialTime: '00:00' }]);
    expect(a.clock.checked).toBe(true); expect(a.time.value).toBe('00:00');
});
it('failed anchor save retains its exact revision and mutation ID for retry', async () => {
    const f = fixture(), a = f.root(); f.write.mockRejectedValueOnce(new Error('lost calendar acknowledgement'));
    a.time.value = '10:30 PM'; a.time.dispatchEvent(new Event('input'));
    await expect(f.flush()).rejects.toThrow('lost calendar');
    await f.flush(); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
});
it('navigation cancels unacknowledged typing instead of saving it onto another scheduler', async () => {
    const f = fixture(), a = f.root(); a.time.value = '11:00 PM'; a.time.dispatchEvent(new Event('input'));
    f.navigate(); await vi.advanceTimersByTimeAsync(1000);
    expect(f.write).not.toHaveBeenCalled(); expect(f.drains.size).toBe(0);
});
it('re-binding a view does not duplicate listeners or writers', async () => {
    const f = fixture(), a = f.root(); f.service.bind(a.root);
    f.service.bind({ querySelectorAll: a.root.querySelectorAll });
    a.day.checked = true; a.day.dispatchEvent(new Event('change')); await f.flush();
    expect(f.write).toHaveBeenCalledOnce(); expect(f.write.mock.calls[0][0]).toEqual({ useDdMmYyFormat: true, initialDate: '01/01/2026' });
});
it('calendar format changes preserve customized anchors and reject foreign fields', () => {
    expect(calendarFormatChange({ initialDate: '12/04/2045' }, 'useDdMmYyFormat', true)).toEqual({ useDdMmYyFormat: true });
    expect(calendarFormatChange({ initialTime: 'Sunrise' }, 'use24hTime', true)).toEqual({ use24hTime: true });
    expect(validCalendarValue('routerModules', {})).toBe(false); expect(validCalendarValue('use24hTime', 'yes')).toBe(false);
});
it('core calendar controls no longer use settings, prompt-rewrite helpers or runtime actions', () => {
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    for (const retired of ['setUse24hTime', 'setUseDdMmYyFormat', 'setInitialDateValue', 'setInitialTimeValue', 'adjustAllStoredTemplatesForTimeFormat', 'rebuildAllModuleInstructions']) expect(index).not.toContain(retired);
    const controller = readFileSync(new URL('../../../multihog/calendar-configuration.js', import.meta.url), 'utf8');
    expect(controller).not.toContain('getSettings'); expect(controller).not.toContain('runtime-bridge');
});

import { beforeEach, afterEach, expect, jest, test } from '@jest/globals';
import { createNativeSettingsSaveScheduler, flushNativeSettingsSource, registerNativeSettingsFlusher } from '../public/scripts/native-settings-source.js';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());
function fixture() {
    const queue = { revision: 4, flush: jest.fn(async () => {}) };
    const save = jest.fn(async () => { queue.revision++; });
    const ready = jest.fn(() => true), onError = jest.fn();
    const scheduler = createNativeSettingsSaveScheduler({ save, getQueue: () => queue, isReady: ready, delay: 600, onError });
    return { scheduler, queue, save, ready, onError };
}
test('generation cannot proceed without an installed acknowledged native source', async () => {
    await expect(flushNativeSettingsSource()).rejects.toMatchObject({ code: 'NATIVE_SETTINGS_NOT_READY' });
    const release = registerNativeSettingsFlusher(async () => undefined);
    try { await expect(flushNativeSettingsSource()).rejects.toMatchObject({ code: 'NATIVE_SETTINGS_NOT_READY' }); }
    finally { release(); }
});
test('coalesces keystrokes and flushes scheduled edits immediately before generation', async () => {
    const { scheduler, save, queue } = fixture(); scheduler.schedule(); scheduler.schedule();
    expect(save).not.toHaveBeenCalled(); expect(await scheduler.flush()).toBe(5);
    expect(save).toHaveBeenCalledTimes(1); expect(queue.flush).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(600); expect(save).toHaveBeenCalledTimes(1);
});
test('waits for an immediate in-flight native queue save without creating another snapshot', async () => {
    const { scheduler, save, queue } = fixture(); let release;
    queue.flush.mockImplementation(() => new Promise(resolve => { release = () => { queue.revision = 9; resolve(); }; }));
    let settled = false; const pending = scheduler.flush().then(value => { settled = true; return value; });
    await Promise.resolve(); expect(settled).toBe(false); expect(save).not.toHaveBeenCalled();
    release(); expect(await pending).toBe(9);
});
test('drains edits made while awaiting an acknowledgement and serializes concurrent barriers', async () => {
    const { scheduler, save } = fixture(); let release;
    save.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    scheduler.schedule(); const first = scheduler.flush(), second = scheduler.flush();
    scheduler.schedule(); release(); await Promise.all([first, second]);
    expect(save).toHaveBeenCalledTimes(2); await jest.advanceTimersByTimeAsync(600); expect(save).toHaveBeenCalledTimes(2);
});
test('a failed acknowledgement fails every later barrier without silently retrying stale native data', async () => {
    const { scheduler, save, onError } = fixture(); const error = new Error('Native revision conflict');
    save.mockRejectedValueOnce(error); scheduler.schedule();
    await expect(scheduler.flush()).rejects.toBe(error); await expect(scheduler.flush()).rejects.toBe(error);
    scheduler.schedule(); expect(onError).toHaveBeenCalledWith(error); expect(save).toHaveBeenCalledTimes(1);
});
test('startup readiness rejection retains the pending edit for a later acknowledged startup flush', async () => {
    const { scheduler, save, ready } = fixture(); ready.mockReturnValue(false); scheduler.schedule();
    await expect(scheduler.flush()).rejects.toMatchObject({ code: 'NATIVE_SETTINGS_NOT_READY' }); expect(save).not.toHaveBeenCalled();
    ready.mockReturnValue(true); await scheduler.flush(); expect(save).toHaveBeenCalledTimes(1);
});
test('scheduled background failures are reported and still block subsequent generation', async () => {
    const { scheduler, save, onError } = fixture(); save.mockRejectedValueOnce(new Error('Commit failed')); scheduler.schedule();
    await jest.advanceTimersByTimeAsync(600); expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Commit failed' }));
    await expect(scheduler.flush()).rejects.toThrow('Commit failed');
});
test('releasing an older source cannot unregister the current core writer', async () => {
    const old = registerNativeSettingsFlusher(async () => 1), current = registerNativeSettingsFlusher(async () => 7);
    try { old(); expect(await flushNativeSettingsSource()).toBe(7); } finally { current(); }
});
test('a previously failed immediate queue cannot be mistaken for a clean acknowledged source', async () => {
    const { scheduler, queue } = fixture(); queue.pending = true;
    await expect(scheduler.flush()).rejects.toMatchObject({ code: 'NATIVE_SETTINGS_UNACKNOWLEDGED' });
});

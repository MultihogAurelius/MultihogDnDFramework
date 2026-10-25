import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindMapUpdaterCadence, createMapAgentConfigurationEditor } from '../../../multihog/native-map-agent-configuration.js';

afterEach(() => vi.useRealTimers());
class Input extends EventTarget { value = ''; }
function fixture() {
    const input = new Input(), fence = new AbortController(), drains = new Set();
    let revision = 3, target = { state: 'loaded', chatId: 'a' }, nonce = 0;
    const value = { mapUpdaterEnabled: true, mapUpdaterRunEvery: 2 };
    const row = { style: { setProperty: vi.fn() } }; input.closest = vi.fn(() => row);
    const read = vi.fn(() => ({ component: 'global-config', scopeId: 'current', revision, value: structuredClone(value) }));
    const write = vi.fn(async (changes, options) => {
        expect(options.expectedRevision).toBe(revision); Object.assign(value, changes); revision++; return read();
    });
    const report = vi.fn(), afterSaved = vi.fn(), createEditor = vi.fn((component, options) => createMapAgentConfigurationEditor(component, {
        ...options, read, global: write, identity: () => target, signal: () => fence.signal, mutationId: () => `cadence-${++nonce}`,
        register: drain => { drains.add(drain); return () => drains.delete(drain); },
    }));
    const options = { read, createEditor, report, afterSaved };
    const control = bindMapUpdaterCadence(input, options);
    return { input, control, options, read, write, createEditor, value, row, report, afterSaved,
        type(text, event = 'input') { input.value = text; input.dispatchEvent(new Event(event)); },
        async flush() { for (const drain of [...drains]) await drain(); },
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}

describe('Map Updater agent-panel cadence', () => {
    it('reads only the two committed global fields without writes or native DOM access', () => {
        const f = fixture(); expect(f.input.value).toBe('2'); expect(f.write).not.toHaveBeenCalled();
        expect(f.createEditor).not.toHaveBeenCalled();
        expect(f.read).toHaveBeenCalledExactlyOnceWith('global-config', { fields: ['mapUpdaterEnabled', 'mapUpdaterRunEvery'] });
        expect(bindMapUpdaterCadence(f.input, f.options)).toBe(f.control); expect(bindMapUpdaterCadence(null)).toBeNull();
    });
    it('coalesces 600ms typing into a cadence-only write and awaits acknowledgement before native refresh', async () => {
        vi.useFakeTimers(); const f = fixture(); f.type('4'); f.type('5');
        await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled(); expect(f.afterSaved).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.write).toHaveBeenCalledExactlyOnceWith({ mapUpdaterRunEvery: 5 }, { expectedRevision: 3, mutationId: 'cadence-1' });
        expect(f.afterSaved).toHaveBeenCalledOnce();
    });
    it('clamps the same one-to-fifty range as native controls and normalizes an empty blur', async () => {
        const f = fixture(); f.type('100', 'change'); expect(f.input.value).toBe('50'); await f.flush();
        expect(f.value.mapUpdaterRunEvery).toBe(50);
        f.type('', 'change'); await f.flush(); expect(f.value.mapUpdaterRunEvery).toBe(1);
    });
    it('preserves a pending draft on committed refresh, while enabled visibility follows acknowledged policy', async () => {
        const f = fixture(); f.type('7'); f.value.mapUpdaterEnabled = false; f.control.refresh();
        expect(f.input.value).toBe('7'); expect(f.row.style.setProperty).toHaveBeenLastCalledWith('display', 'none');
        await f.flush(); f.value.mapUpdaterEnabled = true; f.control.refresh();
        expect(f.input.value).toBe('7'); expect(f.row.style.setProperty).toHaveBeenLastCalledWith('display', 'flex');
    });
    it('retains the exact uncertain envelope and reports failure without refreshing native controls', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost cadence acknowledgement'));
        f.type('7'); await expect(f.flush()).rejects.toThrow('lost cadence');
        expect(f.afterSaved).not.toHaveBeenCalled(); expect(f.report).toHaveBeenCalledOnce();
        await f.flush(); expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]); expect(f.afterSaved).toHaveBeenCalledOnce();
    });
    it('does not write a detached timer into another chat or publish a detached result', async () => {
        vi.useFakeTimers(); const f = fixture(); f.type('7'); f.navigate(); await vi.advanceTimersByTimeAsync(600);
        expect(f.write).not.toHaveBeenCalled(); expect(f.afterSaved).not.toHaveBeenCalled();
    });
    it('fails before binding when committed authority is unavailable and disposal removes event handlers', () => {
        const input = new Input(); const createEditor = vi.fn();
        expect(() => bindMapUpdaterCadence(input, { read: () => { throw new Error('unavailable'); }, createEditor })).toThrow('unavailable');
        input.dispatchEvent(new Event('input')); expect(createEditor).not.toHaveBeenCalled();
        const f = fixture(); f.control.dispose(); f.type('7'); expect(f.createEditor).not.toHaveBeenCalled();
    });
});

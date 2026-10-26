import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorldPanelEditor, readWorldPanelState } from '../../../multihog/world-panel-state.js';

afterEach(() => vi.useRealTimers());
function fixture(component = 'global-config') {
    const fence = new AbortController(), drains = new Set();
    const read = vi.fn(name => ({ component: name, scopeId: name === 'global-config' ? 'current' : 'a', revision: 3,
        value: { worldProgressionEnabled: false, worldProgressionIntervalHours: 24, worldProgressionLocationsPerReport: 3,
            worldProgressionLastFiredAtMinutes: 100, worldProgressionLastFiredPeriodLabel: 'Day 1', currentMemo: 'Memo' } }));
    const commit = vi.fn(async (value, options) => ({ component, scopeId: component === 'global-config' ? 'current' : 'a', revision: options.expectedRevision + 1, value }));
    const saved = vi.fn(), error = vi.fn();
    const options = { identity: () => ({ state: 'loaded', chatId: 'a' }), signal: () => fence.signal, read, global: commit, campaign: commit,
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: vi.fn(() => 'world-id'), onSaved: saved, onError: error };
    return { editor: createWorldPanelEditor(component, options), options, commit, fence, drains, saved, error };
}

describe('owning World panel preferences', () => {
    it('debounces global interval edits without a campaign or settings snapshot write', async () => {
        vi.useFakeTimers(); const f = fixture();
        f.editor.stage({ worldProgressionIntervalHours: 12 }); f.editor.stage({ worldProgressionIntervalHours: 48 });
        await vi.advanceTimersByTimeAsync(599); expect(f.commit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ worldProgressionIntervalHours: 48 }, { expectedRevision: 3, mutationId: 'world-id' });
        expect(f.drains.size).toBe(0); expect(f.saved).toHaveBeenCalledOnce();
    });
    it('routes campaign location limits and atomic timeline resets to their own authorities', async () => {
        const f = fixture('campaign-config'); await f.editor.save({ worldProgressionLocationsPerReport: 5 });
        expect(f.commit.mock.calls[0][1]).toMatchObject({ chatId: 'a', component: 'campaign-config', expectedRevision: 3 });
        const g = fixture('scheduler');
        expect(() => g.editor.stage({ worldProgressionLastFiredAtMinutes: -1 })).toThrow('owning World');
        await g.editor.save({ worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '', worldProgressionNextDueAtMinutes: -1 });
        expect(g.commit.mock.calls[0][1].component).toBe('scheduler');
        expect(() => f.editor.stage({ worldProgressionEnabled: true })).toThrow('owning World');
        expect(() => f.editor.stage({ worldProgressionLocationsPerReport: 13 })).toThrow('owning World');
    });
    it('retains the same global mutation on uncertain failure and publishes only its acknowledgement', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new TypeError('lost ack'));
        f.editor.stage({ worldProgressionEnabled: true }, 0); await expect(f.editor.flush()).rejects.toThrow('lost ack');
        expect(f.saved).not.toHaveBeenCalled(); expect(f.drains.size).toBe(1);
        await f.editor.flush(); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]); expect(f.saved).toHaveBeenCalledOnce();
    });
    it('fences navigation and refuses malformed acknowledgements', async () => {
        const f = fixture(); f.editor.stage({ worldProgressionEnabled: true }, 0); f.fence.abort(); await f.editor.flush();
        expect(f.commit).not.toHaveBeenCalled(); expect(f.drains.size).toBe(0);
        expect(() => f.editor.stage({ worldProgressionEnabled: true })).toThrow('campaign changed');
        const g = fixture(); g.commit.mockResolvedValueOnce({ scopeId: 'foreign', component: 'global-config', revision: 4, value: { worldProgressionEnabled: true } });
        await expect(g.editor.save({ worldProgressionEnabled: true })).rejects.toThrow('Invalid World'); expect(g.saved).not.toHaveBeenCalled();
    });
    it('does not write a campaign preference after that same chat changes to failed load state', async () => {
        const f = fixture('campaign-config'); let loaded = true;
        const editor = createWorldPanelEditor('campaign-config', { ...f.options,
            identity: () => ({ state: loaded ? 'loaded' : 'failed', chatId: 'a' }) });
        editor.stage({ worldProgressionLocationsPerReport: 5 }, 0); loaded = false;
        await expect(editor.flush()).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.commit).not.toHaveBeenCalled(); f.fence.abort();
    });
    it('reads only the explicit status fields and fails on foreign campaign state', () => {
        const f = fixture(); const state = readWorldPanelState(f.options);
        expect(state.currentMemo).toBe('Memo');
        expect(f.options.read.mock.calls.map(([name]) => name)).toEqual(['global-config', 'campaign-config', 'scheduler', 'tracker']);
        expect(f.options.read.mock.calls.at(-1)[1]).toEqual({ chatId: 'a', fields: ['currentMemo'] });
        expect(readWorldPanelState({ ...f.options, identity: () => ({ state: 'failed' }) }).available).toBe(false);
        expect(() => readWorldPanelState({ ...f.options, read: () => ({ scopeId: 'foreign', value: {} }) })).toThrow('not loaded');
    });
});

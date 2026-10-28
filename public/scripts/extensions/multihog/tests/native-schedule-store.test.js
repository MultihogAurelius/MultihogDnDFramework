import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }),
    getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { bindNativeScheduleControls, createNativeScheduleEditor } from '../../../multihog/native-schedule-controls.js';
afterEach(() => vi.unstubAllGlobals());
class Control extends EventTarget { value = ''; disabled = false; }
it('coalesces native World/Evolution values and retries their exact mutation through the real store barrier', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let accepted;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 3, value: {} }, campaign: {}, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/global/commit') throw new Error(`Unexpected ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Lost native schedule acknowledgement'); }
        expect(body).toEqual(accepted);
        return new Response(JSON.stringify({ revision: 4, value: { worldProgressionIntervalHours: 12, mapEvolutionIntervalHours: 16 } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const world = new Control(), evolution = new Control(), render = vi.fn();
    const root = { querySelector: id => id === '#rpg_world_progression_interval' ? world : id === '#rpg_map_evolution_interval_hours' ? evolution : null };
    bindNativeScheduleControls(root, { render, report: vi.fn(), createEditor: (component, hooks) =>
        createNativeScheduleEditor(component, { ...hooks, mutationId: () => 'native-schedule-retry' }) });
    world.value = '12'; world.dispatchEvent(new Event('input')); evolution.value = '16'; evolution.dispatchEvent(new Event('input'));
    await expect(flushStateSaves()).rejects.toThrow('Lost native'); expect(render).not.toHaveBeenCalled();
    expect(readStateComponent('global-config', { fields: ['worldProgressionIntervalHours'] }).value.worldProgressionIntervalHours).toBe(24);
    expect(appStateClient.writable).toBe(false); await flushStateSaves();
    expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({ expectedRevision: 3, mutationId: 'native-schedule-retry' });
    expect(requests[0].operations.filter(operation => ['worldProgressionIntervalHours', 'mapEvolutionIntervalHours'].includes(operation.path)))
        .toEqual([{ type: 'set', path: 'worldProgressionIntervalHours', value: 12 }, { type: 'set', path: 'mapEvolutionIntervalHours', value: 16 }]);
    expect(world.value).toBe('12'); expect(evolution.value).toBe('16'); expect(render).toHaveBeenCalledOnce();
    expect(getStateStoreStatus()).toMatchObject({ dirty: false, pending: false, unsafe: false });
});

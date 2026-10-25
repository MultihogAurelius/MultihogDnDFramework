import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindNativeMapAgentConfiguration, refreshNativeMapAgentConfiguration, createMapAgentConfigurationEditor } from '../../../multihog/native-map-agent-configuration.js';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';

afterEach(() => vi.useRealTimers());
class Control extends EventTarget { value = ''; checked = false; disabled = false; }
function fixture() {
    let target = { state: 'loaded', chatId: 'a' };
    const fence = new AbortController(), drains = new Set();
    const values = { 'global-config': { mapEvolutionOnSitePreset: 'dynamic', mapEvolutionLookback: 20,
        mapEvolutionMaxTokens: 25000, mapEvolutionCompressEnabled: true, mapEvolutionCompressThreshold: 10000,
        mapEvolutionNarratorCommitTokens: 2000, mapEvolutionSystemPrompt: 'Custom main', mapEvolutionCompressSystemPrompt: 'Custom compression',
        mapArchitectLookback: 12, mapArchitectMaxTokens: 25000, mapArchitectSystemPrompt: 'Custom Architect',
        mapUpdaterEnabled: true, mapUpdaterRunEvery: 1, mapUpdaterMaxTokens: 25000, mapUpdaterSystemPrompt: 'Custom Updater' },
    map: { mapEvolutionWorldReportLookback: 5 } };
    const revisions = { 'global-config': 3, map: 4 };
    const read = vi.fn(component => ({ component, scopeId: component === 'global-config' ? 'current' : target.chatId,
        revision: revisions[component], value: structuredClone(values[component]) }));
    const write = vi.fn(async (component, changes, options) => {
        expect(options.expectedRevision).toBe(revisions[component]);
        Object.assign(values[component], structuredClone(changes)); revisions[component]++;
        return read(component);
    });
    const nodes = new Map();
    for (const id of ['onsite_preset', 'lookback', 'max_tokens', 'compress_enabled', 'compress_threshold',
        'narrator_commit_tokens', 'world_report_lookback', 'system_prompt', 'compress_prompt', 'reset_prompt', 'reset_compress_prompt']) {
        nodes.set('#rpg_map_evolution_' + id, new Control());
    }
    for (const [agent, suffixes] of [['architect', ['lookback', 'max_tokens', 'system_prompt', 'reset_prompt']],
        ['updater', ['enabled', 'run_every', 'max_tokens', 'system_prompt', 'reset_prompt']]]) {
        for (const suffix of suffixes) nodes.set(`#rpg_map_${agent}_${suffix}`, new Control());
    }
    const root = { querySelector: selector => nodes.get(selector) || null }, report = vi.fn(), notify = vi.fn();
    const createEditor = vi.fn((component, hooks) => createMapAgentConfigurationEditor(component, { ...hooks,
        identity: () => target, signal: () => fence.signal, read,
        global: (changes, options) => write('global-config', changes, options),
        campaign: (changes, options) => write(options.component, changes, options),
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: () => 'configuration-edit' }));
    const options = { identity: () => target, signal: () => fence.signal, read, createEditor, report, notify };
    const binding = bindNativeMapAgentConfiguration(root, options);
    return { root, options, binding, nodes, values, read, write, report, notify, createEditor,
        input(name, value) { const node = nodes.get('#rpg_map_evolution_' + name); node.value = value; node.dispatchEvent(new Event('input')); },
        click(name) { nodes.get('#rpg_map_evolution_' + name).dispatchEvent(new Event('click')); },
        async flush() { for (const drain of [...drains]) await drain(); },
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}

describe('native map-agent configuration ownership', () => {
    it('initializes from committed owning fields without writing, and rebinds no duplicate handlers', () => {
        const f = fixture(); expect(f.write).not.toHaveBeenCalled(); expect(f.createEditor).not.toHaveBeenCalled();
        expect(f.nodes.get('#rpg_map_evolution_system_prompt').value).toBe('Custom main');
        expect(f.nodes.get('#rpg_map_evolution_world_report_lookback').value).toBe('5');
        expect(bindNativeMapAgentConfiguration(f.root, f.options)).toBe(f.binding);
        for (const [component, options] of f.read.mock.calls) {
            expect(options.fields.every(key => stateAuthorityForKey(key) === component)).toBe(true);
            expect(options.fields).not.toContain('currentMemo'); expect(options.fields).not.toContain('mapEvolutionThreadsBySite');
        }
    });
    it('coalesces only edited global fields for 600ms and joins the common save drain', async () => {
        vi.useFakeTimers(); const f = fixture();
        f.input('system_prompt', 'Edited'); f.input('lookback', '0'); f.input('max_tokens', '32000');
        await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', {
            mapEvolutionSystemPrompt: 'Edited', mapEvolutionLookback: 0, mapEvolutionMaxTokens: 32000,
        }, { expectedRevision: 3, mutationId: 'configuration-edit' });
        f.input('compress_prompt', 'Other'); await f.flush(); expect(f.values['global-config'].mapEvolutionCompressSystemPrompt).toBe('Other');
    });
    it('writes report lookback only to the captured campaign map component', async () => {
        const f = fixture(); f.input('world_report_lookback', '7'); await f.flush();
        expect(f.write).toHaveBeenCalledExactlyOnceWith('map', { mapEvolutionWorldReportLookback: 7 },
            { expectedRevision: 4, mutationId: 'configuration-edit', chatId: 'a', component: 'map' });
    });
    it('coalesces Architect, Updater and Evolution edits into the same global revision queue', async () => {
        vi.useFakeTimers(); const f = fixture();
        for (const [id, value] of [['architect_lookback', '0'], ['updater_run_every', '3'], ['architect_system_prompt', 'New architecture'],
            ['updater_system_prompt', 'New updater']]) {
            const node = f.nodes.get('#rpg_map_' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        f.input('system_prompt', 'New evolution');
        await vi.advanceTimersByTimeAsync(600);
        expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', { mapArchitectLookback: 0, mapUpdaterRunEvery: 3,
            mapArchitectSystemPrompt: 'New architecture', mapUpdaterSystemPrompt: 'New updater', mapEvolutionSystemPrompt: 'New evolution' },
        { expectedRevision: 3, mutationId: 'configuration-edit' });
    });
    it('resets Architect and Updater prompts only after acknowledgement and reports the owning feature', async () => {
        const f = fixture();
        for (const [agent, title] of [['architect', 'Map Architect'], ['updater', 'Map Updater']]) {
            const node = f.nodes.get(`#rpg_map_${agent}_reset_prompt`); node.dispatchEvent(new Event('click'));
            await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith(title));
        }
        expect(f.write.mock.calls.map(([, values]) => Object.keys(values))).toEqual([['mapArchitectSystemPrompt'], ['mapUpdaterSystemPrompt']]);
    });
    it('keeps pending prompt text during committed refresh and does not erase typing during acknowledgement', async () => {
        const f = fixture(); let finish;
        f.write.mockImplementationOnce((component, changes) => new Promise(resolve => { finish = () => {
            Object.assign(f.values[component], changes); resolve({ component, scopeId: 'current', revision: 4, value: structuredClone(f.values[component]) });
        }; }));
        f.input('system_prompt', 'First'); const pending = f.flush();
        f.input('system_prompt', 'Newer'); refreshNativeMapAgentConfiguration(f.root);
        expect(f.nodes.get('#rpg_map_evolution_system_prompt').value).toBe('Newer');
        // Simulate the next committed revision for the second queued draft.
        f.write.mockImplementationOnce(async (component, changes, options) => {
            expect(options.expectedRevision).toBe(4); Object.assign(f.values[component], changes);
            return { component, scopeId: 'current', revision: 5, value: structuredClone(f.values[component]) };
        });
        finish(); await pending; expect(f.values['global-config'].mapEvolutionSystemPrompt).toBe('Newer');
    });
    it('announces reset only after acknowledgement, and a failed reset leaves the old prompt visible', async () => {
        const f = fixture(); f.write.mockRejectedValueOnce(new Error('reset failed'));
        f.click('reset_prompt'); expect(f.nodes.get('#rpg_map_evolution_reset_prompt').disabled).toBe(true);
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(f.notify).not.toHaveBeenCalled(); expect(f.nodes.get('#rpg_map_evolution_system_prompt').value).toBe('Custom main');
        await vi.waitFor(() => expect(f.nodes.get('#rpg_map_evolution_reset_prompt').disabled).toBe(false));
        f.click('reset_prompt'); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
        expect(f.nodes.get('#rpg_map_evolution_system_prompt').value).not.toBe('Custom main');
    });
    it('discards a detached debounce instead of writing another campaign', async () => {
        vi.useFakeTimers(); const f = fixture(); f.input('world_report_lookback', '7'); f.navigate();
        await vi.advanceTimersByTimeAsync(600); await f.flush(); expect(f.write).not.toHaveBeenCalled();
    });
    it('rejects invalid policy values before staging and reports failed immediate toggles without success', async () => {
        const f = fixture(); const editor = createMapAgentConfigurationEditor('global-config', { read: f.read,
            identity: () => ({ state: 'loaded', chatId: 'a' }), signal: () => new AbortController().signal });
        for (const changes of [{ mapEvolutionOnSitePreset: 'unknown' }, { mapEvolutionLookback: -1 },
            { mapEvolutionMaxTokens: 500 }, { mapEvolutionSystemPrompt: false }, { currentMemo: 'wrong owner' }]) {
            expect(() => editor.stage(changes)).toThrow('Valid owning');
        }
        f.write.mockRejectedValueOnce(new Error('toggle failed'));
        const toggle = f.nodes.get('#rpg_map_evolution_compress_enabled'); toggle.checked = false; toggle.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.notify).not.toHaveBeenCalled();
    });
});

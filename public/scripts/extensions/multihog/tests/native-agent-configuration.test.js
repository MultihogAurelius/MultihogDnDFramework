import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindNativeAgentConfiguration, refreshNativeAgentConfiguration, createAgentConfigurationEditor } from '../../../multihog/native-agent-configuration.js';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';
import { DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT } from '../world-skeleton-prompt.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { createHash } from 'node:crypto';
import { AGENT_POLICY_CONTROLS } from '../../../multihog/agent-policy-contract.js';
import { GENERAL_CONFIGURATION_CONTROLS } from '../../../multihog/general-configuration-contract.js';
import { RNG_CONTROLS } from '../../../multihog/rng-configuration-contract.js';
import { PORTRAIT_PROMPT_CONTROLS } from '../../../multihog/portrait-prompt-contract.js';
import { IMAGE_PREFERENCE_CONTROLS } from '../../../multihog/image-preferences-contract.js';
import { NPC_CARD_CONTROLS } from '../../../multihog/npc-card-preferences.js';

afterEach(() => vi.useRealTimers());
class Control extends EventTarget { value = ''; checked = false; disabled = false; }
function fixture(initialTarget = { state: 'loaded', chatId: 'a' }) {
    let target = initialTarget;
    const fence = new AbortController(), drains = new Set();
    const values = { 'global-config': { mapEvolutionOnSitePreset: 'dynamic', mapEvolutionLookback: 20,
        mapEvolutionMaxTokens: 25000, mapEvolutionCompressEnabled: true, mapEvolutionCompressThreshold: 10000,
        mapEvolutionNarratorCommitTokens: 2000, mapEvolutionSystemPrompt: 'Custom main', mapEvolutionCompressSystemPrompt: 'Custom compression',
        mapArchitectLookback: 12, mapArchitectMaxTokens: 25000, mapArchitectSystemPrompt: 'Custom Architect',
        mapUpdaterEnabled: true, mapUpdaterRunEvery: 1, mapUpdaterMaxTokens: 25000, mapUpdaterSystemPrompt: 'Custom Updater',
        worldProgressionKeepActive: 1, worldProgressionSystemPrompt: 'Custom World', worldProgressionSkeletonSystemPrompt: 'Custom Skeleton',
        fullReviewStateMode: false, routerSystemPromptTemplate: 'Custom Agent', routerAgentSharedContextTemplate: 'Custom Shared' },
    map: { mapEvolutionWorldReportLookback: 5, worldProgressionConsolidateEnabled: false,
        worldProgressionConsolidateInterval: 7, worldProgressionExclusionList: '', worldProgressionSkeletonAtmosphereSummary: 'Existing source',
        worldProgressionSkeletonAtmosphereLookback: 30, worldProgressionSkeletonFactions: 4,
        worldProgressionSkeletonLocations: 4, worldProgressionSkeletonConflicts: 3 },
    'campaign-config': { worldProgressionHistoryLookback: 0, worldProgressionLookback: 20, worldProgressionLocationRandomize: true,
        worldProgressionInjectionPosition: 4, worldProgressionInjectionRole: 0, worldProgressionInjectionDepth: 3,
        systemPromptTemplate: 'Custom Core', userPromptSuffix: 'Custom Suffix' } };
    const revisions = { 'global-config': 3, map: 4, 'campaign-config': 5 };
    Object.assign(values['global-config'], { enabled: true, routerEnabled: true, routerPaused: false, lookbackSinceLastUser: true,
        lookbackMessages: 2, trackerHistoryCount: 1, fullAuditMaxTokens: 32000, stateTrackerRunEvery: 1, stateTrackerSwipeRollback: true,
        routerLookbackSinceLastRun: true, routerLookbackSinceLastUser: false, routerRunEvery: 3, routerMaxTurns: 5, routerMaxActivations: 12,
        routerMaxKeywordOverflow: 6, routerNativeKeywordActivation: false, routerIncludeHidden: false, routerSwipeRollback: true });
    Object.assign(values['campaign-config'], { routerLookback: 4, loreInjectionPosition: 4, loreInjectionRole: 0, loreInjectionDepth: 4,
        routerDefaultPosition: 4, routerDefaultRole: 0, routerDefaultDepth: 4, routerDefaultOrder: 100 });
    const defaults = buildDefaultSettings();
    for (const [, key] of [...GENERAL_CONFIGURATION_CONTROLS, ...RNG_CONTROLS, ...PORTRAIT_PROMPT_CONTROLS, ...IMAGE_PREFERENCE_CONTROLS, ...NPC_CARD_CONTROLS]) values[stateAuthorityForKey(key)][key] = defaults[key];
    values['global-config'].locationImages = true;
    const read = vi.fn(component => ({ component, scopeId: component === 'global-config' ? 'current' : target.chatId,
        revision: revisions[component], value: structuredClone(values[component]) }));
    const write = vi.fn(async (component, changes, options) => {
        expect(options.expectedRevision).toBe(revisions[component]);
        Object.assign(values[component], structuredClone(changes)); revisions[component]++;
        return read(component);
    });
    const nodes = new Map();
    for (const [id] of PORTRAIT_PROMPT_CONTROLS) { const node = new Control(); node.style = {}; nodes.set('#' + id, node); }
    for (const [id] of IMAGE_PREFERENCE_CONTROLS) { const node = new Control(); node.style = {}; nodes.set('#' + id, node); }
    for (const [id] of NPC_CARD_CONTROLS) { const node = new Control(); node.style = {}; nodes.set(id.startsWith('input[') ? id : '#' + id, node); }
    for (const kind of ['npc', 'character', 'location']) nodes.set(`#rpg_portrait_${kind}_btn_reset_prompt`, new Control());
    for (const id of ['onsite_preset', 'lookback', 'max_tokens', 'compress_enabled', 'compress_threshold',
        'narrator_commit_tokens', 'world_report_lookback', 'system_prompt', 'compress_prompt', 'reset_prompt', 'reset_compress_prompt']) {
        nodes.set('#rpg_map_evolution_' + id, new Control());
    }
    for (const [agent, suffixes] of [['architect', ['lookback', 'max_tokens', 'system_prompt', 'reset_prompt']],
        ['updater', ['enabled', 'run_every', 'max_tokens', 'system_prompt', 'reset_prompt']]]) {
        for (const suffix of suffixes) nodes.set(`#rpg_map_${agent}_${suffix}`, new Control());
    }
    for (const suffix of ['keep_active', 'history_lookback', 'lookback', 'location_randomize', 'consolidate_enabled', 'consolidate_interval',
        'exclusion_list', 'system_prompt', 'btn_reset_prompt', 'injection_position', 'injection_depth', 'injection_depth_container', 'consolidate_interval_container',
        'skeleton_atmosphere', 'skeleton_atmosphere_lookback', 'skeleton_factions', 'skeleton_locations', 'skeleton_conflicts', 'skeleton_system_prompt', 'btn_reset_skeleton_prompt']) {
        const node = new Control(); node.style = {}; nodes.set('#rpg_world_progression_' + suffix, node);
    }
    for (const id of ['full_review_mode', 'full_review_note', 'core_prompt', 'user_prompt_suffix', 'btn_reset_prompt', 'router_prompt', 'router_agent_context']) {
        const node = new Control(); node.style = {}; nodes.set('#rpg_tracker_' + id, node);
    }
    for (const [id, key, kind] of AGENT_POLICY_CONTROLS) {
        const node = new Control(); node.style = {}; nodes.set('#' + id, node);
        if (kind === 'position-role') {
            node.options = [...(key === 'routerDefaultPosition' ? [0, 1, 2, 3, 5, 6, 7] : [0])].map(n => ({ value: String(n), dataset: { role: '' } }))
                .concat([0, 1, 2].map(role => ({ value: '4', dataset: { role: String(role) } })));
            Object.defineProperty(node, 'selectedOptions', { get() { return node.options.filter(option => option.selected); } });
        }
    }
    for (const [id, , kind, mode] of [...GENERAL_CONFIGURATION_CONTROLS, ...RNG_CONTROLS]) {
        const node = new Control(), classes = new Set(); node.style = {};
        node.classList = { toggle(key, active) { if (active) classes.add(key); else classes.delete(key); }, contains: key => classes.has(key) };
        node.value = ['choice-radio', 'choice-button'].includes(kind) ? mode : '';
        nodes.set(id.startsWith('#') || id.startsWith('input[') ? id : '#' + id, node);
    }
    for (const id of ['rpg_tracker_lookback_numeric_row', 'rpg_tracker_router_lookback_numeric_row', 'rt-agent-router-lookback-container',
        'rpg_tracker_lore_injection_depth_container', 'rpg_tracker_router_default_depth_container', 'rt-agent-pause-banner']) {
        const node = new Control(); node.style = {}; nodes.set('#' + id, node);
    }
    const position = nodes.get('#rpg_world_progression_injection_position');
    position.options = [{ value: '0', dataset: { role: '' } }, ...[0, 1, 2].map(role => ({ value: '4', dataset: { role: String(role) } }))];
    Object.defineProperty(position, 'selectedOptions', { get() { return position.options.filter(option => option.selected); } });
    const root = { querySelector: selector => nodes.get(selector) || null }, report = vi.fn(), notify = vi.fn();
    const createEditor = vi.fn((component, hooks) => createAgentConfigurationEditor(component, { ...hooks,
        identity: () => target, signal: () => fence.signal, read,
        global: (changes, options) => write('global-config', changes, options),
        campaign: (changes, options) => write(options.component, changes, options),
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: () => 'configuration-edit' }));
    const confirmReset = vi.fn(() => true);
    const afterSaved = vi.fn();
    const options = { identity: () => target, signal: () => fence.signal, read, createEditor, report, notify, confirmReset, afterSaved,
        flush: vi.fn(async () => { for (const drain of [...drains]) await drain(); }) };
    const binding = bindNativeAgentConfiguration(root, options);
    return { root, options, binding, nodes, values, read, write, report, notify, createEditor, confirmReset, afterSaved,
        input(name, value) { const node = nodes.get('#rpg_map_evolution_' + name); node.value = value; node.dispatchEvent(new Event('input')); },
        click(name) { nodes.get('#rpg_map_evolution_' + name).dispatchEvent(new Event('click')); },
        async flush() { for (const drain of [...drains]) await drain(); },
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}

it('edits pacing, advanced RNG and relationship defaults with no chat open', async () => {
    const f = fixture({ state: 'unloaded', chatId: '' });
    const pacing = f.nodes.get('input[name="rpg_narrative_pacing"][value="shorter_outputs"]');
    const dice = f.nodes.get('#rpg_tracker_dice_d100_mode');
    const relationship = f.nodes.get('#rpg_sysprompt_mod_npc_rel_bars');
    for (const node of [pacing, dice, relationship]) {
        expect(node.disabled).toBe(false);
        node.checked = true;
        node.dispatchEvent(new Event('change'));
    }
    await vi.waitFor(() => expect(f.values['global-config'].narratorDefaults).toMatchObject({
        narrativePacing: 'shorter_outputs', diceD100Mode: true, rngQueueD100: true, npcRelationshipBars: true,
    }));
    expect(f.write.mock.calls.every(([component]) => component === 'global-config')).toBe(true);
    const core = f.nodes.get('#rpg_tracker_core_prompt');
    expect(core.disabled).toBe(true);
    expect(core.value).toBe(buildDefaultSettings().systemPromptTemplate);
});

describe('shared native and Agent-panel policy ownership', () => {
    it('coalesces cleanup and direct-lookback inputs into one owning global write after 600 ms', async () => {
        vi.useFakeTimers(); const f = fixture();
        for (const [id, value] of [['rt-cleanup-threshold-inp', '450'], ['rt-cleanup-every-inp', '3'], ['rt-prompt-context-val', '0']]) {
            const input = f.nodes.get('#' + id); input.value = value; input.dispatchEvent(new Event('input'));
        }
        await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.write.mock.calls[0].slice(0, 2)).toEqual(['global-config', { routerCleanupTokenThreshold: 450, routerCleanupEvery: 3, directPromptContext: 0 }]);
        expect(f.afterSaved).toHaveBeenCalledOnce();
    });
    it('publishes manual lore inclusion only after its exact global acknowledgement and retries the original failed write', async () => {
        const f = fixture(), node = f.nodes.get('#rpg_tracker_ctx_worldinfo');
        let finish; f.write.mockImplementationOnce((component, changes) => new Promise(resolve => { finish = () => {
            Object.assign(f.values[component], changes); f.values[component].debugMode = true;
            resolve({ ...f.read(component), revision: 4 });
        }; }));
        node.checked = true; node.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        expect(node.checked).toBe(false); expect(node.disabled).toBe(true); expect(f.afterSaved).not.toHaveBeenCalled();
        expect(f.write.mock.calls[0].slice(0, 2)).toEqual(['global-config', { ctxWorldInfo: true }]);
        finish(); await vi.waitFor(() => expect(node.disabled).toBe(false)); expect(node.checked).toBe(true);
        expect(f.values['global-config'].debugMode).toBe(true);
        const retry = fixture(), retryNode = retry.nodes.get('#rpg_tracker_ctx_worldinfo');
        retry.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
        retryNode.checked = true; retryNode.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(retry.report).toHaveBeenCalledOnce());
        expect(retryNode.checked).toBe(false);
        retryNode.checked = true; retryNode.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(retry.afterSaved).toHaveBeenCalledOnce());
        expect(retry.write).toHaveBeenCalledTimes(2);
        expect(retry.write.mock.calls[0]).toEqual(retry.write.mock.calls[1]);
    });
    it('both legacy Basic-mode retirement buttons await one acknowledged owning write and cannot re-enable the mode', async () => {
        const f = fixture(), first = f.nodes.get('#rpg_tracker_router_retire_basic'), second = f.nodes.get('#rt-agent-retire-basic');
        f.values['global-config'].routerBasicMode = true; f.binding.refresh();
        expect(first.style.display).toBe(''); expect(second.style.display).toBe('');
        f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
        first.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(first.style.display).toBe(''); expect(second.style.display).toBe('');
        second.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.afterSaved).toHaveBeenCalledOnce());
        expect(f.write).toHaveBeenCalledTimes(2); expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
        expect(f.write.mock.calls[0].slice(0, 2)).toEqual(['global-config', { routerBasicMode: false }]);
        expect(first.style.display).toBe('none'); expect(second.style.display).toBe('none');
        const editor = createAgentConfigurationEditor('global-config', { read: f.read,
            identity: () => ({ state: 'loaded', chatId: 'a' }), signal: () => new AbortController().signal });
        expect(() => editor.stage({ routerBasicMode: true })).toThrow('Valid owning');
    });
    it('coalesces NPC word targets globally and writes relationship visibility only to its campaign owner', async () => {
        const f = fixture();
        for (const [id, value] of [['rpg_tracker_npc_major_words', '333'], ['rpg_tracker_npc_minor_words', '111']]) {
            const node = f.nodes.get('#' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        const bars = f.nodes.get('#rpg_tracker_npc_rel_bars'); bars.checked = true; bars.dispatchEvent(new Event('change')); await f.flush();
        expect(f.write.mock.calls).toHaveLength(2);
        expect(f.write.mock.calls.find(([component]) => component === 'global-config')[1]).toEqual({ npcMajorWords: 333, npcMinorWords: 111 });
        expect(f.write.mock.calls.find(([component]) => component === 'campaign-config')[1]).toEqual({ npcRelationshipBars: true });
        expect(f.nodes.get('#rpg_sysprompt_mod_npc_rel_bars').checked).toBe(true);
    });
    it('waits for canonical image flags and saves the Real-Time bundle as one global write', async () => {
        const f = fixture(), node = f.nodes.get('#rpg_tracker_portrait_auto_scene_view');
        let finish; f.write.mockImplementationOnce((component, changes) => new Promise(resolve => { finish = () => {
            Object.assign(f.values[component], changes); resolve({ ...f.read(component), revision: 4 });
        }; }));
        node.checked = true; node.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce()); expect(node.checked).toBe(false); expect(node.disabled).toBe(true);
        expect(f.afterSaved).not.toHaveBeenCalled();
        finish(); await vi.waitFor(() => expect(node.disabled).toBe(false)); expect(node.checked).toBe(true);
        expect(f.afterSaved).toHaveBeenCalledOnce();
        expect(f.write.mock.calls[0][0]).toBe('global-config');
        expect(f.write.mock.calls[0][1]).toMatchObject({ portraitAutoGenerateSceneView: true, portraitAutoGenerateLocations: false,
            portraitRegenerateVisitedLocations: true, locationImages: true, portraitLocationIncludePresentNpcs: true });
    });
    it('drains custom scene typing before Real-Time enable and never replaces that custom prompt', async () => {
        const f = fixture(), input = f.nodes.get('#rpg_portrait_location_system_prompt'), node = f.nodes.get('#rpg_tracker_portrait_auto_scene_view');
        input.value = 'Hand-written custom scene'; input.dispatchEvent(new Event('input'));
        node.checked = true; node.dispatchEvent(new Event('change')); await f.flush();
        expect(f.values['global-config'].portraitLocationSystemPrompt).toBe('Hand-written custom scene');
        expect(f.write.mock.calls[1][1]).not.toHaveProperty('portraitLocationSystemPrompt');
    });
    it('drains portrait typing before NPC policy and preserves the custom prompt', async () => {
        const f = fixture(), input = f.nodes.get('#rpg_portrait_location_system_prompt'), toggle = f.nodes.get('#rpg_portrait_location_include_present_npcs');
        input.value = 'My custom scene'; input.dispatchEvent(new Event('input'));
        toggle.checked = true; toggle.dispatchEvent(new Event('change'));
        await f.flush();
        expect(f.values['global-config']).toMatchObject({ portraitLocationSystemPrompt: 'My custom scene', portraitLocationIncludePresentNpcs: true, activePortraitPromptPresetId: '' });
        expect(f.write.mock.calls.map(call => Object.keys(call[1]))).toEqual([
            ['portraitLocationSystemPrompt', 'activePortraitPromptPresetId'], ['portraitLocationIncludePresentNpcs'],
        ]);
    });
    it('waits for reset acknowledgement before success and fences detached portrait inputs', async () => {
        const f = fixture(), button = f.nodes.get('#rpg_portrait_npc_btn_reset_prompt');
        f.write.mockRejectedValueOnce(new Error('portrait reset failed'));
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(f.notify).not.toHaveBeenCalled();
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.write.mock.calls[1][2]).toEqual(f.write.mock.calls[0][2]);
        f.navigate(); const input = f.nodes.get('#rpg_portrait_npc_system_prompt'); input.value = 'Detached'; input.dispatchEvent(new Event('input'));
        expect(f.write).toHaveBeenCalledTimes(2);
    });
    it('treats reset after new typing as a new intent rather than swallowing that reset as an old retry', async () => {
        const f = fixture(), button = f.nodes.get('#rpg_portrait_npc_btn_reset_prompt'), input = f.nodes.get('#rpg_portrait_npc_system_prompt');
        f.write.mockRejectedValueOnce(new Error('reset acknowledgement failed'));
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        input.value = 'Typing after the failed reset'; input.dispatchEvent(new Event('input'));
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.values['global-config'].portraitNpcSystemPrompt).toBe(buildDefaultSettings().portraitNpcSystemPrompt);
        expect(input.value).toBe(buildDefaultSettings().portraitNpcSystemPrompt);
    });
    it('serializes mode and d100 transforms against acknowledged state, and drains both before navigation', async () => {
        const f = fixture(), hybrid = f.nodes.get('input[name="rpg_sysprompt_rng_mode"][value="hybrid"]'), d100 = f.nodes.get('#rpg_tracker_dice_d100_mode');
        hybrid.checked = true; hybrid.dispatchEvent(new Event('change'));
        d100.checked = true; d100.dispatchEvent(new Event('change'));
        await f.flush();
        expect(f.write).toHaveBeenCalledTimes(2);
        expect(f.write.mock.calls[0][1]).toMatchObject({ diceFunctionTool: true, rngToolD20: true });
        expect(f.write.mock.calls[1][1]).toMatchObject({ diceD100Mode: true, rngToolD100: true, rngQueueD100: true, rngToolD20: false, rngQueueD20: false });
        expect(f.values['campaign-config']).toMatchObject({ rngEnabled: true, diceFunctionTool: true, diceD100Mode: true });
    });
    it('coalesces general fonts and agent prompt fields through the same inspected global owner', async () => {
        const f = fixture();
        for (const [id, value] of [['rpg_tracker_font_size', '21'], ['rpg_agent_font_size', '19'], ['rpg_tracker_router_prompt', 'Typed Agent']]) {
            const node = f.nodes.get('#' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        await f.flush();
        expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', { fontSize: 21, agentFontSize: 19, routerSystemPromptTemplate: 'Typed Agent' }, expect.any(Object));
        expect(f.read).toHaveBeenCalledWith('global-config', { fields: [] });
        expect(f.afterSaved).toHaveBeenCalledWith({ component: 'global-config', keys: ['fontSize', 'agentFontSize', 'routerSystemPromptTemplate'] });
    });
    it('keeps general checkbox and layout rendering committed until acknowledgement', async () => {
        const f = fixture(), apply = f.write.getMockImplementation(); let finish;
        f.write.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(apply(...args)); }));
        const debug = f.nodes.get('#rpg_tracker_debug'); debug.checked = true; debug.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        expect(debug.checked).toBe(false); expect(debug.disabled).toBe(true); expect(f.afterSaved).not.toHaveBeenCalled();
        finish(); await vi.waitFor(() => expect(debug.checked).toBe(true));
        const tabs = f.nodes.get('#rpg_tracker_layout_mode_seg button[data-value="tabs"]');
        tabs.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.write).toHaveBeenCalledTimes(2));
        expect(tabs.classList.contains('active')).toBe(true); expect(f.write.mock.calls[1][1]).toEqual({ panelLayoutMode: 'tabs' });
    });
    it('saves native pacing alongside a pending Core prompt in the campaign authority only', async () => {
        const f = fixture(), core = f.nodes.get('#rpg_tracker_core_prompt'); core.value = 'New Core'; core.dispatchEvent(new Event('input'));
        const pacing = f.nodes.get('input[name="rpg_narrative_pacing"][value="high_agency"]'); pacing.checked = true; pacing.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        expect(f.write.mock.calls[0][0]).toBe('campaign-config');
        expect(f.write.mock.calls[0][1]).toEqual({ systemPromptTemplate: 'New Core', narrativePacing: 'high_agency' });
        expect(pacing.checked).toBe(true);
    });
    it('rejects unknown enum values and wrong authorities without claiming success', async () => {
        const f = fixture(), worth = f.nodes.get('#rpg_tracker_inventory_worth_mode'); worth.value = 'invented'; worth.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(f.write).not.toHaveBeenCalled(); expect(f.afterSaved).not.toHaveBeenCalled();
        expect(() => createAgentConfigurationEditor('global-config', { ...f.options }).stage({ narrativePacing: 'normal' })).toThrow('owning');
    });
    it('waits for Tracker pause acknowledgement and writes only the global paused field', async () => {
        const f = fixture(), apply = f.write.getMockImplementation(); let finish;
        f.write.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(apply(...args)); }));
        const pause = f.nodes.get('#rpg-tracker-pause-btn');
        expect(pause.title).toBe('Pause Tracker');
        pause.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        expect(pause.title).toBe('Pause Tracker'); expect(pause.disabled).toBe(true);
        expect(f.write.mock.calls[0][0]).toBe('global-config');
        expect(f.write.mock.calls[0][1]).toEqual({ paused: true });
        finish(); await vi.waitFor(() => expect(pause.title).toBe('Resume Tracker'));
        expect(pause.disabled).toBe(false);
    });
    it('retains a failed pause envelope and never paints an unacknowledged pause', async () => {
        const f = fixture(), pause = f.nodes.get('#rpg-tracker-pause-btn');
        f.write.mockRejectedValueOnce(new Error('offline'));
        pause.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(pause.title).toBe('Pause Tracker');
        const first = f.write.mock.calls[0];
        await f.flush();
        expect(f.write.mock.calls[1]).toEqual(first);
        expect(pause.title).toBe('Resume Tracker');
    });
    it('coalesces panel caps and native cadence with other global prompt edits', async () => {
        const f = fixture();
        for (const [id, value] of [['rt-agent-router-max-activations', '17'], ['rpg_tracker_router_run_every', '4'], ['rpg_tracker_router_prompt', 'New Lore Prompt']]) {
            const node = f.nodes.get('#' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        expect(f.nodes.get('#rpg_tracker_router_max_activations').value).toBe('12'); await f.flush();
        expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', { routerMaxActivations: 17, routerRunEvery: 4, routerSystemPromptTemplate: 'New Lore Prompt' }, expect.any(Object));
        expect(f.nodes.get('#rpg_tracker_router_max_activations').value).toBe('17');
        expect(f.nodes.get('#rt-agent-router-run-every').value).toBe('4');
    });
    it('commits lookback flags together and updates the other view only after acknowledgement', async () => {
        const f = fixture(), apply = f.write.getMockImplementation(); let finish;
        f.write.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(apply(...args)); }));
        const user = f.nodes.get('#rpg_tracker_router_lookback_since_last_user'); user.checked = true; user.dispatchEvent(new Event('change'));
        expect(f.nodes.get('#rt-agent-lookback-mode-user').checked).toBe(false);
        finish(); await vi.waitFor(() => expect(f.nodes.get('#rt-agent-lookback-mode-user').checked).toBe(true));
        expect(f.write.mock.calls[0][1]).toEqual({ routerLookbackSinceLastRun: false, routerLookbackSinceLastUser: true });
        const fixed = f.nodes.get('#rt-agent-lookback-mode-fixed'); fixed.checked = true; fixed.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.nodes.get('#rpg_tracker_router_lookback_numeric_row').style.opacity).toBe('1'));
    });
    it('saves placement role and depth as one campaign write, accepting zero depth and all entry positions', async () => {
        const f = fixture(), position = f.nodes.get('#rpg_tracker_lore_injection_position');
        for (const option of position.options) option.selected = option.value === '0'; position.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce()); expect(f.write.mock.calls[0][1]).toEqual({ loreInjectionPosition: 0, loreInjectionRole: 0 });
        expect(f.nodes.get('#rpg_tracker_lore_injection_depth_container').style.display).toBe('none');
        const depth = f.nodes.get('#rpg_tracker_router_default_depth'); depth.value = '0'; depth.dispatchEvent(new Event('input')); await f.flush();
        expect(f.write.mock.calls[1][1]).toEqual({ routerDefaultDepth: 0 });
        expect(() => createAgentConfigurationEditor('campaign-config', { ...f.options }).stage({ loreInjectionPosition: 4 })).toThrow('owning');
    });
    it('retains the original editor and pending envelope when panel nodes are replaced', async () => {
        const f = fixture(), old = f.nodes.get('#rt-agent-router-max-activations'); old.value = '18'; old.dispatchEvent(new Event('input'));
        const replacement = new Control(); replacement.style = {}; f.nodes.set('#rt-agent-router-max-activations', replacement);
        refreshNativeAgentConfiguration(f.root); expect(f.createEditor).toHaveBeenCalledOnce();
        old.value = '9'; old.dispatchEvent(new Event('input')); await f.flush();
        expect(f.write.mock.calls[0][1]).toEqual({ routerMaxActivations: 18 }); expect(replacement.value).toBe('18');
    });
    it('preserves zero keyword overflow, clamps declared bounds, and persists pause only on acknowledgement', async () => {
        const f = fixture();
        for (const [id, value] of [['rt-agent-router-kw-overflow-cap', '0'], ['rpg_tracker_router_max_activations', '99']]) {
            const node = f.nodes.get('#' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        await f.flush(); expect(f.write.mock.calls[0][1]).toEqual({ routerMaxKeywordOverflow: 0, routerMaxActivations: 20 });
        const pause = f.nodes.get('#rt-agent-router-pause-btn'); pause.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(pause.textContent).toBe('▶')); expect(f.nodes.get('#rt-agent-pause-banner').textContent).toBe('AGENT PAUSED');
        pause.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(pause.textContent).toBe('⏸'));
    });
});

describe('owning Tracker and Lore prompt inputs', () => {
    it('coalesces Core and suffix typing for 600ms without saving other components', async () => {
        vi.useFakeTimers(); const f = fixture();
        for (const [id, value] of [['core_prompt', 'Typed Core'], ['user_prompt_suffix', 'Typed Suffix']]) {
            const node = f.nodes.get('#rpg_tracker_' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(1);
        expect(f.write).toHaveBeenCalledExactlyOnceWith('campaign-config', { systemPromptTemplate: 'Typed Core', userPromptSuffix: 'Typed Suffix' },
            expect.objectContaining({ expectedRevision: 5, chatId: 'a' }));
    });
    it('shares the global queue across Lore and other native agent prompts', async () => {
        const f = fixture();
        for (const [id, value] of [['router_prompt', 'Typed Agent'], ['router_agent_context', 'Typed Shared']]) {
            const node = f.nodes.get('#rpg_tracker_' + id); node.value = value; node.dispatchEvent(new Event('input'));
        }
        f.input('system_prompt', 'Typed Evolution'); await f.flush();
        expect(f.write).toHaveBeenCalledExactlyOnceWith('global-config', { routerSystemPromptTemplate: 'Typed Agent',
            routerAgentSharedContextTemplate: 'Typed Shared', mapEvolutionSystemPrompt: 'Typed Evolution' }, expect.objectContaining({ expectedRevision: 3 }));
    });
    it('drains pending Core text before enabling Full Review and restores custom text after disabling', async () => {
        const f = fixture(), core = f.nodes.get('#rpg_tracker_core_prompt'), mode = f.nodes.get('#rpg_tracker_full_review_mode');
        core.value = 'Keep my custom Core'; core.dispatchEvent(new Event('input'));
        mode.checked = true; mode.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledTimes(2));
        expect(f.write.mock.calls.map(call => call[0])).toEqual(['campaign-config', 'global-config']);
        expect(f.values['campaign-config'].systemPromptTemplate).toBe('Keep my custom Core'); expect(core.disabled).toBe(true);
        expect(core.value).not.toBe('Keep my custom Core');
        mode.checked = false; mode.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(core.disabled).toBe(false)); expect(core.value).toBe('Keep my custom Core');
    });
    it('retains typed text through a failed save/refresh and retries the same envelope', async () => {
        const f = fixture(), core = f.nodes.get('#rpg_tracker_core_prompt'); core.value = 'Unsaved Core'; core.dispatchEvent(new Event('input'));
        f.write.mockRejectedValueOnce(new Error('lost text acknowledgement')); await expect(f.flush()).rejects.toThrow('lost text');
        refreshNativeAgentConfiguration(f.root); expect(core.value).toBe('Unsaved Core');
        await f.flush(); expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    });
    it('does not change Full Review when drain fails or navigation occurs during drain', async () => {
        const f = fixture(), mode = f.nodes.get('#rpg_tracker_full_review_mode');
        f.options.flush.mockRejectedValueOnce(new Error('pending memo failure')); mode.checked = true; mode.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalled()); expect(f.write).not.toHaveBeenCalled();
        let finish; f.options.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        mode.dispatchEvent(new Event('change')); f.navigate(); finish();
        await Promise.resolve(); await Promise.resolve(); expect(f.write).not.toHaveBeenCalled();
    });
});

describe('native agent configuration ownership', () => {
    it('shares the canonical Skeleton prompt with factory defaults without changing any shipped text', () => {
        expect(buildDefaultSettings().worldProgressionSkeletonSystemPrompt).toBe(DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT);
        expect(DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT).toHaveLength(1267);
        expect(createHash('sha256').update(DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT).digest('hex'))
            .toBe('8ff81c94b364f788850487c1b7c910f5311a74ea0fbf99bec31bed3c4655a413');
    });
    it('initializes from committed owning fields without writing, and rebinds no duplicate handlers', () => {
        const f = fixture(); expect(f.write).not.toHaveBeenCalled(); expect(f.createEditor).not.toHaveBeenCalled();
        expect(f.nodes.get('#rpg_map_evolution_system_prompt').value).toBe('Custom main');
        expect(f.nodes.get('#rpg_map_evolution_world_report_lookback').value).toBe('5');
        expect(bindNativeAgentConfiguration(f.root, f.options)).toBe(f.binding);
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
    it('writes World controls to their registry-owned components without copying other authorities', async () => {
        const f = fixture();
        const edit = (name, value) => { const node = f.nodes.get('#rpg_world_progression_' + name); node.value = value; node.dispatchEvent(new Event('input')); };
        edit('keep_active', '2'); edit('lookback', '0'); edit('history_lookback', '4');
        edit('consolidate_interval', '12'); edit('exclusion_list', 'Dreamlands'); await f.flush();
        expect(f.write.mock.calls.map(([component, changes, options]) => ({ component, changes, chatId: options.chatId })))
            .toEqual([{ component: 'global-config', changes: { worldProgressionKeepActive: 2 }, chatId: undefined },
                { component: 'campaign-config', changes: { worldProgressionLookback: 0, worldProgressionHistoryLookback: 4 }, chatId: 'a' },
                { component: 'map', changes: { worldProgressionConsolidateInterval: 12, worldProgressionExclusionList: 'Dreamlands' }, chatId: 'a' }]);
    });
    it('commits World injection position and role together and derives depth visibility from the acknowledgement', async () => {
        const f = fixture(), position = f.nodes.get('#rpg_world_progression_injection_position');
        position.options.forEach(option => { option.selected = option.value === '4' && option.dataset.role === '2'; });
        position.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
        expect(f.write).toHaveBeenCalledWith('campaign-config', { worldProgressionInjectionPosition: 4, worldProgressionInjectionRole: 2 },
            { expectedRevision: 5, mutationId: 'configuration-edit', chatId: 'a', component: 'campaign-config' });
        await vi.waitFor(() => expect(position.disabled).toBe(false));
        position.options.forEach(option => { option.selected = option.value === '0'; }); position.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(f.values['campaign-config'].worldProgressionInjectionPosition).toBe(0));
        expect(f.values['campaign-config'].worldProgressionInjectionRole).toBe(0);
        expect(f.nodes.get('#rpg_world_progression_injection_depth_container').style.display).toBe('none');
        const editor = createAgentConfigurationEditor('campaign-config', { read: f.read, identity: () => ({ state: 'loaded', chatId: 'a' }), signal: () => new AbortController().signal });
        expect(() => editor.stage({ worldProgressionInjectionPosition: 4 })).toThrow('Valid owning');
        expect(() => editor.stage({ worldProgressionInjectionRole: 2 })).toThrow('Valid owning');
    });
    it('shows World consolidation settings only after the owning map write is acknowledged', async () => {
        const f = fixture(); let finish;
        f.write.mockImplementationOnce((component, changes, options) => new Promise(resolve => { finish = () => {
            Object.assign(f.values[component], changes); resolve({ component, scopeId: 'a', revision: options.expectedRevision + 1, value: structuredClone(f.values[component]) });
        }; }));
        const toggle = f.nodes.get('#rpg_world_progression_consolidate_enabled');
        toggle.checked = true; toggle.dispatchEvent(new Event('change'));
        expect(f.nodes.get('#rpg_world_progression_consolidate_interval_container').style.display).toBe('none');
        finish(); await vi.waitFor(() => expect(f.nodes.get('#rpg_world_progression_consolidate_interval_container').style.display).toBe(''));
    });
    it('preserves the World reset confirmation and never paints factory text before acknowledgement', async () => {
        const f = fixture(), button = f.nodes.get('#rpg_world_progression_btn_reset_prompt');
        f.confirmReset.mockReturnValueOnce(false); button.dispatchEvent(new Event('click')); expect(f.write).not.toHaveBeenCalled();
        f.write.mockRejectedValueOnce(new Error('World reset failed')); button.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(f.nodes.get('#rpg_world_progression_system_prompt').value).toBe('Custom World'); expect(f.notify).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(button.disabled).toBe(false)); button.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith('World Progression'));
        expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    });
    it('writes Skeleton source and category counts as map leaves, including valid zero counts', async () => {
        const f = fixture();
        for (const [name, value] of [['skeleton_atmosphere', 'New source'], ['skeleton_atmosphere_lookback', '0'],
            ['skeleton_factions', '0'], ['skeleton_locations', '2'], ['skeleton_conflicts', '0']]) {
            const node = f.nodes.get('#rpg_world_progression_' + name); node.value = value; node.dispatchEvent(new Event('input'));
        }
        await f.flush();
        expect(f.write).toHaveBeenCalledExactlyOnceWith('map', { worldProgressionSkeletonAtmosphereSummary: 'New source',
            worldProgressionSkeletonAtmosphereLookback: 0, worldProgressionSkeletonFactions: 0,
            worldProgressionSkeletonLocations: 2, worldProgressionSkeletonConflicts: 0 },
        { expectedRevision: 4, mutationId: 'configuration-edit', chatId: 'a', component: 'map' });
    });
    it('does not overwrite a pending source draft with a committed generated source', async () => {
        const f = fixture(), node = f.nodes.get('#rpg_world_progression_skeleton_atmosphere');
        node.value = 'Typed during generation'; node.dispatchEvent(new Event('input'));
        f.values.map.worldProgressionSkeletonAtmosphereSummary = 'Generated source';
        refreshNativeAgentConfiguration(f.root); expect(node.value).toBe('Typed during generation');
        await f.flush(); expect(f.values.map.worldProgressionSkeletonAtmosphereSummary).toBe('Typed during generation');
    });
    it('resets the Skeleton prompt from the same canonical default after confirmation and acknowledgement', async () => {
        const f = fixture(), button = f.nodes.get('#rpg_world_progression_btn_reset_skeleton_prompt');
        f.confirmReset.mockReturnValueOnce(false); button.dispatchEvent(new Event('click')); expect(f.write).not.toHaveBeenCalled();
        button.dispatchEvent(new Event('click')); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith('World Skeleton'));
        expect(f.write.mock.calls[0][1]).toEqual({ worldProgressionSkeletonSystemPrompt: DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT });
        expect(f.nodes.get('#rpg_world_progression_skeleton_system_prompt').value).toBe(DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT);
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
        f.input('system_prompt', 'Newer'); refreshNativeAgentConfiguration(f.root);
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
        const f = fixture(); const editor = createAgentConfigurationEditor('global-config', { read: f.read,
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

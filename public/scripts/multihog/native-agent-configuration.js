import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { buildDefaultSettings, FULL_REVIEW_STATE_SYSTEM_PROMPT, FULL_REVIEW_USER_PROMPT_SUFFIX } from '../extensions/multihog/src/state/defaults.js';
import { DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT } from '../extensions/multihog/map-evolution-prompt.js';
import { DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT } from '../extensions/multihog/map-evolution-compress-prompt.js';
import { DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT } from '../extensions/multihog/map-architect-prompt.js';
import { DEFAULT_MAP_UPDATER_SYSTEM_PROMPT } from '../extensions/multihog/map-updater-prompt.js';
import { DEFAULT_WORLD_PROGRESSION_SYSTEM_PROMPT } from '../extensions/multihog/world-progression-prompt.js';
import { DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT } from '../extensions/multihog/world-skeleton-prompt.js';
import { stateAuthorityForKey } from './schema-registry.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { holdScheduleControl, isScheduleControlBusy } from './schedule-status.js';
import { AGENT_POLICY_CONTROLS, AGENT_POSITION_ROLES, AGENT_LOOKBACK_FIELDS, invalidAgentPolicy } from './agent-policy-contract.js';
import { renderRuntimeStatus } from './runtime-status.js';
import { GENERAL_CONFIGURATION_CONTROLS, renderGeneralConfiguration } from './general-configuration-contract.js';
import { RNG_CONTROLS, RNG_FIELDS, rngMode, rngConfigurationChange, renderOnboardingRng } from './rng-configuration-contract.js';
import { PORTRAIT_PROMPT_CONTROLS, PORTRAIT_PROMPT_READ_FIELDS, PORTRAIT_PROMPT_FIELDS, PORTRAIT_TEXT_FIELDS,
    validPortraitPromptValue, portraitPromptIntent } from './portrait-prompt-contract.js';
import { IMAGE_PREFERENCE_CONTROLS, IMAGE_PREFERENCE_FIELDS, imagePreferenceChange, validImagePreferenceValue } from './image-preferences-contract.js';
import { syncLocationImageControls } from './location-image-controls.js';
import { NPC_CARD_CONTROLS, NPC_CARD_FIELDS, validNpcCardValue } from './npc-card-preferences.js';
import { RELATIONSHIP_PREFERENCE_FIELDS, validRelationshipPreference } from './relationship-preferences.js';
import { narratorConfigurationComponent, readNarratorConfiguration, resolveNarratorDefaults, validNarratorDefaults } from './narrator-defaults.js';

const controls = [
    ...GENERAL_CONFIGURATION_CONTROLS,
    ...RNG_CONTROLS,
    ...PORTRAIT_PROMPT_CONTROLS,
    ...IMAGE_PREFERENCE_CONTROLS,
    ...NPC_CARD_CONTROLS,
    ...AGENT_POLICY_CONTROLS,
    ['rpg_tracker_full_review_mode', 'fullReviewStateMode', 'checkbox'],
    ['rpg_tracker_core_prompt', 'systemPromptTemplate', 'text'],
    ['rpg_tracker_user_prompt_suffix', 'userPromptSuffix', 'text'],
    ['rpg_tracker_router_prompt', 'routerSystemPromptTemplate', 'text'],
    ['rpg_tracker_router_agent_context', 'routerAgentSharedContextTemplate', 'text'],
    ['rpg_tracker_router_combat_guidance_agent', 'routerCombatProfileGuidanceAgentTemplate', 'text'],
    ['rpg_tracker_router_rel_section_agent', 'routerRelSectionAgentTemplate', 'text'],
    ['rpg_tracker_router_auto_pass_restriction', 'routerAutoPassRestrictionTemplate', 'text'],
    ['rpg_tracker_router_manual_pass_restriction', 'routerManualPassRestrictionTemplate', 'text'],
    ['rpg_tracker_router_existing_npc_nudge', 'routerExistingNpcNudgeTemplate', 'text'],
    ['rpg_world_progression_keep_active', 'worldProgressionKeepActive', 'number', 1, Number.MAX_SAFE_INTEGER, 1],
    ['rpg_world_progression_history_lookback', 'worldProgressionHistoryLookback', 'number', 0, Number.MAX_SAFE_INTEGER, 0],
    ['rpg_world_progression_lookback', 'worldProgressionLookback', 'number', 0, Number.MAX_SAFE_INTEGER, 20],
    ['rpg_world_progression_location_randomize', 'worldProgressionLocationRandomize', 'checkbox'],
    ['rpg_world_progression_consolidate_enabled', 'worldProgressionConsolidateEnabled', 'checkbox'],
    ['rpg_world_progression_consolidate_interval', 'worldProgressionConsolidateInterval', 'number', 2, 128, 7],
    ['rpg_world_progression_exclusion_list', 'worldProgressionExclusionList', 'text'],
    ['rpg_world_progression_system_prompt', 'worldProgressionSystemPrompt', 'text'],
    ['rpg_world_progression_injection_position', 'worldProgressionInjectionPosition', 'position-role'],
    ['rpg_world_progression_injection_depth', 'worldProgressionInjectionDepth', 'number', 0, 9999, 3],
    ['rpg_world_progression_skeleton_atmosphere', 'worldProgressionSkeletonAtmosphereSummary', 'text'],
    ['rpg_world_progression_skeleton_atmosphere_lookback', 'worldProgressionSkeletonAtmosphereLookback', 'number', 0, Number.MAX_SAFE_INTEGER, 30],
    ['rpg_world_progression_skeleton_factions', 'worldProgressionSkeletonFactions', 'number', 0, 128, 4],
    ['rpg_world_progression_skeleton_locations', 'worldProgressionSkeletonLocations', 'number', 0, 128, 4],
    ['rpg_world_progression_skeleton_conflicts', 'worldProgressionSkeletonConflicts', 'number', 0, 128, 3],
    ['rpg_world_progression_skeleton_system_prompt', 'worldProgressionSkeletonSystemPrompt', 'text'],
    ['rpg_map_architect_lookback', 'mapArchitectLookback', 'number', 0, 100, 12],
    ['rpg_map_architect_max_tokens', 'mapArchitectMaxTokens', 'number', 1000, 32000, 25000],
    ['rpg_map_architect_system_prompt', 'mapArchitectSystemPrompt', 'text'],
    ['rpg_map_updater_enabled', 'mapUpdaterEnabled', 'checkbox'],
    ['rpg_map_updater_run_every', 'mapUpdaterRunEvery', 'number', 1, 50, 1],
    ['rpg_map_updater_max_tokens', 'mapUpdaterMaxTokens', 'number', 1000, 32000, 25000],
    ['rpg_map_updater_system_prompt', 'mapUpdaterSystemPrompt', 'text'],
    ['rpg_map_evolution_onsite_preset', 'mapEvolutionOnSitePreset', 'select'],
    ['rpg_map_evolution_lookback', 'mapEvolutionLookback', 'number', 0, 100, 20],
    ['rpg_map_evolution_max_tokens', 'mapEvolutionMaxTokens', 'number', 1000, 32000, 25000],
    ['rpg_map_evolution_compress_enabled', 'mapEvolutionCompressEnabled', 'checkbox'],
    ['rpg_map_evolution_compress_threshold', 'mapEvolutionCompressThreshold', 'number', 500, 100000, 10000],
    ['rpg_map_evolution_narrator_commit_tokens', 'mapEvolutionNarratorCommitTokens', 'number', 200, 20000, 2000],
    ['rpg_map_evolution_world_report_lookback', 'mapEvolutionWorldReportLookback', 'number', 1, 20, 5],
    ['rpg_map_evolution_system_prompt', 'mapEvolutionSystemPrompt', 'text'],
    ['rpg_map_evolution_compress_prompt', 'mapEvolutionCompressSystemPrompt', 'text'],
];
const resets = [
    ['rpg_portrait_npc_btn_reset_prompt', 'portraitNpcSystemPrompt', null, 'NPC/PC Portrait', 'Reset NPC/PC Portrait Prompt to default?'],
    ['rpg_portrait_character_btn_reset_prompt', 'portraitCharacterSystemPrompt', null, 'Character/Party/Combat Portrait', 'Reset Character/Party/Combat Portrait Prompt to default?'],
    ['rpg_portrait_location_btn_reset_prompt', 'portraitLocationSystemPrompt', null, 'Location Scene', 'Reset Location Scene Prompt to default?'],
    ['rpg_world_progression_btn_reset_prompt', 'worldProgressionSystemPrompt', DEFAULT_WORLD_PROGRESSION_SYSTEM_PROMPT,
        'World Progression', 'Reset World Progression system prompt to default?'],
    ['rpg_world_progression_btn_reset_skeleton_prompt', 'worldProgressionSkeletonSystemPrompt', DEFAULT_WORLD_SKELETON_SYSTEM_PROMPT,
        'World Skeleton', 'Reset World Skeleton system prompt to default?'],
    ['rpg_map_architect_reset_prompt', 'mapArchitectSystemPrompt', DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT, 'Map Architect'],
    ['rpg_map_updater_reset_prompt', 'mapUpdaterSystemPrompt', DEFAULT_MAP_UPDATER_SYSTEM_PROMPT, 'Map Updater'],
    ['rpg_map_evolution_reset_prompt', 'mapEvolutionSystemPrompt', DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT, 'Map Evolution'],
    ['rpg_map_evolution_reset_compress_prompt', 'mapEvolutionCompressSystemPrompt', DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT, 'Map Evolution compression'],
];
const authority = stateAuthorityForKey;
const narratorFields = ['narrativePacing', 'npcRelationshipBars', ...RNG_FIELDS];
const { systemPromptTemplate, userPromptSuffix } = buildDefaultSettings();
const defaultTrackerPrompts = { systemPromptTemplate, userPromptSuffix };
const keys = [...new Set([...controls.map(([, key]) => key), ...Object.values(AGENT_POSITION_ROLES), ...AGENT_LOOKBACK_FIELDS, ...PORTRAIT_PROMPT_READ_FIELDS, ...IMAGE_PREFERENCE_FIELDS, ...RELATIONSHIP_PREFERENCE_FIELDS, 'enabled', 'narratorDefaults'])];
const fields = Object.fromEntries([...new Set(keys.map(authority))].map(component => [component,
    keys.filter(key => authority(key) === component)]));
const valid = (key, value) => {
    if (key === 'narratorDefaults') return validNarratorDefaults(value);
    if (RELATIONSHIP_PREFERENCE_FIELDS.includes(key)) return validRelationshipPreference(key, value);
    if (PORTRAIT_PROMPT_FIELDS.includes(key)) return validPortraitPromptValue(key, value);
    if (IMAGE_PREFERENCE_FIELDS.includes(key)) return validImagePreferenceValue(key, value);
    if (NPC_CARD_FIELDS.includes(key)) return validNpcCardValue(key, value);
    if (Object.values(AGENT_POSITION_ROLES).includes(key)) return [0, 1, 2].includes(value);
    if (AGENT_LOOKBACK_FIELDS.includes(key)) return typeof value === 'boolean';
    const definition = controls.find(([, field]) => field === key);
    if (!definition) return false;
    const [, , kind, min, max] = definition;
    if (kind === 'force-off') return value === false;
    if (kind === 'text') return typeof value === 'string' && value.length <= 256 * 1024;
    if (kind === 'choice') return min.includes(value);
    if (['choice-button', 'choice-radio'].includes(kind)) return controls.filter(([, field]) => field === key).some(([, , , choice]) => choice === value);
    if (['checkbox', 'toggle', 'rng-mode', 'rng-d100', 'rng-flag'].includes(kind)) return typeof value === 'boolean';
    if (kind === 'select') return ['standard', 'dynamic'].includes(value);
    if (kind === 'position-role') return (key === 'routerDefaultPosition' ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 4]).includes(value);
    return Number.isSafeInteger(value) && value >= min && value <= max;
};
export function createAgentConfigurationEditor(component, options = {}) {
    return createOwnedPreferenceEditor(component, { label: 'Native configuration', fields, valid,
        matches: (a, b, key) => ['savedPortraitPromptPresets', 'narratorDefaults'].includes(key) ? JSON.stringify(a) === JSON.stringify(b) : Object.is(a, b),
        validGroup: (_component, selected, values) => [...Object.entries(AGENT_POSITION_ROLES), AGENT_LOOKBACK_FIELDS]
            .every(pair => !pair.some(key => selected.includes(key)) || (pair.every(key => selected.includes(key)) && !invalidAgentPolicy(values, pair))),
    }, options);
}

const bindings = new WeakMap();
export function refreshNativeAgentConfiguration(root = globalThis.document) { const owner = bindings.get(root); owner?.rebind().refresh(); }

/** Other first-party views join the same component owner, not a competing writer. */
export function commitNativeConfigurationValues(component, values, { chatId, signal, root = globalThis.document } = {}) {
    const target = getChatIdentity();
    if (signal?.aborted || typeof chatId !== 'string' || !['loaded', 'unloaded'].includes(target.state)
        || (target.chatId || '') !== chatId || (component !== 'global-config' && (target.state !== 'loaded' || !chatId))) throw new Error('The configuration view campaign changed.');
    const binding = bindings.get(root);
    if (!binding) throw new Error('The configuration owner is not ready.');
    return binding.save(component, values);
}

export function commitNativeRngIntent(intent, { chatId, signal, root = globalThis.document } = {}) {
    const target = getChatIdentity();
    const component = narratorConfigurationComponent(target);
    if (signal?.aborted || !component || (target.chatId || '') !== chatId) throw new Error('The RNG view campaign changed.');
    const captured = structuredClone(intent);
    if (component === 'global-config') return commitNarratorDefaults(defaults => ({
        ...defaults, ...rngConfigurationChange(defaults, captured),
    }), { chatId, signal, root });
    const binding = bindings.get(root);
    if (!binding) throw new Error('The configuration owner is not ready.');
    return binding.transform('campaign-config', RNG_FIELDS, values => rngConfigurationChange(values, captured));
}

export function commitNarratorDefaults(derive, { chatId, signal, root = globalThis.document } = {}) {
    if (signal?.aborted || chatId !== '' || narratorConfigurationComponent(getChatIdentity()) !== 'global-config') {
        throw new Error('The narrator defaults view changed.');
    }
    const binding = bindings.get(root);
    if (!binding) throw new Error('The configuration owner is not ready.');
    return binding.transform('global-config', ['narratorDefaults'], values => ({
        narratorDefaults: derive(values.narratorDefaults || {}),
    }));
}

export function commitNarratorConfigurationValues(component, values, options) {
    return component === 'global-config' ? commitNarratorDefaults(defaults => ({ ...defaults, ...values }), options)
        : commitNativeConfigurationValues(component, values, options);
}

export function commitNativePortraitPromptIntent(intent, { chatId = '', signal, root = globalThis.document } = {}) {
    const target = getChatIdentity();
    if (signal?.aborted || (target.chatId || '') !== chatId || (chatId && target.state !== 'loaded')) throw new Error('The portrait prompt view campaign changed.');
    const binding = bindings.get(root);
    if (!binding) throw new Error('The configuration owner is not ready.');
    const captured = structuredClone(intent);
    return binding.transform('global-config', PORTRAIT_PROMPT_READ_FIELDS, values => portraitPromptIntent(values, captured));
}

export function commitNativeImagePreferenceIntent(intent, { chatId = '', signal, root = globalThis.document } = {}) {
    const target = getChatIdentity();
    if (signal?.aborted || (target.chatId || '') !== chatId || (chatId && target.state !== 'loaded')) throw new Error('The image preference view campaign changed.');
    const binding = bindings.get(root);
    if (!binding) throw new Error('The configuration owner is not ready.');
    const captured = structuredClone(intent);
    return binding.transform('global-config', IMAGE_PREFERENCE_FIELDS, values => imagePreferenceChange(values, captured));
}

const relationshipBindings = new WeakMap();
export function bindNpcRelationshipBars(input) {
    if (!input || relationshipBindings.has(input)) return;
    const target = getChatIdentity(); input.disabled = !narratorConfigurationComponent(target);
    if (!input.disabled) input.checked = Boolean(readNarratorConfiguration(readStateComponent, target, ['npcRelationshipBars']).npcRelationshipBars);
    const change = async () => {
        if (input.disabled) return;
        const target = getChatIdentity(), fence = getChatViewSignal(), value = input.checked;
        const component = narratorConfigurationComponent(target);
        if (!component) return;
        const release = holdScheduleControl(input, fence);
        try {
            input.checked = Boolean(readNarratorConfiguration(readStateComponent, target, ['npcRelationshipBars']).npcRelationshipBars);
            await commitNarratorConfigurationValues(component, { npcRelationshipBars: value }, { chatId: target.chatId || '', signal: fence });
        } catch (error) { if (!fence.aborted) globalThis.toastr?.error(error.message, 'Relationship settings were not saved'); }
        finally { release(); refreshNativeAgentConfiguration(); }
    };
    input.addEventListener('change', change); relationshipBindings.set(input, change);
}

const cadenceBindings = new WeakMap();
/** The detached agent panel reads and edits cadence directly, without a native-input mirror. */
export function bindMapUpdaterCadence(input, {
    read = readStateComponent, createEditor = createAgentConfigurationEditor,
    afterSaved = () => refreshNativeAgentConfiguration(),
    report = error => globalThis.toastr?.error(error.message, 'Map cadence was not saved'),
} = {}) {
    if (!input) return null;
    if (cadenceBindings.has(input)) return cadenceBindings.get(input);
    let editor;
    const refresh = () => {
        const view = read('global-config', { fields: ['mapUpdaterEnabled', 'mapUpdaterRunEvery'] });
        if (view.scopeId !== 'current') throw new Error('Map cadence authority is not loaded.');
        input.closest?.('[data-map-updater-cadence]')?.style.setProperty('display', view.value.mapUpdaterEnabled === false ? 'none' : 'flex');
        if (!editor?.isCurrent() || !editor.hasPending('mapUpdaterRunEvery')) input.value = String(view.value.mapUpdaterRunEvery ?? 1);
    };
    const stage = normalize => {
        if (!normalize && !input.value.trim()) return;
        const parsed = parseInt(input.value, 10), value = Math.max(1, Math.min(50, Number.isFinite(parsed) ? parsed : 1));
        if (normalize) input.value = String(value);
        try {
            if (!editor?.isCurrent()) editor = createEditor('global-config', {
                onSaved: () => { refresh(); afterSaved(); }, onError: report,
            });
            editor.stage({ mapUpdaterRunEvery: value }, 600);
        } catch (error) { report(error); }
    };
    const onInput = () => stage(false), onChange = () => stage(true);
    refresh();
    input.addEventListener('input', onInput); input.addEventListener('change', onChange);
    const record = { refresh, dispose() {
        input.removeEventListener('input', onInput); input.removeEventListener('change', onChange); cadenceBindings.delete(input);
    } };
    cadenceBindings.set(input, record); return record;
}

/** Prompt and policy inputs own only their registered fields; they never stage a settings projection. */
export function bindNativeAgentConfiguration(root = globalThis.document, {
    identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    createEditor = createAgentConfigurationEditor, afterSaved = () => {},
    report = error => globalThis.toastr?.error(error.message, 'Configuration was not saved'),
    notify = title => globalThis.toastr?.success(`${title} prompt reset.`),
    confirmReset = message => globalThis.confirm(message),
    flush = flushStateSaves,
} = {}) {
    const nodes = [...controls, ...resets].map(([id]) => root?.querySelector?.(id.startsWith('#') || id.startsWith('input[') ? id : `#${id}`));
    const previous = bindings.get(root);
    if (previous && nodes.every((node, index) => node === previous.nodes[index])) return previous;
    previous?.dispose();
    const editors = previous?.editors || new Map(), resetRequests = previous?.resetRequests || new Map(), edits = previous?.edits || { version: 0 }, listeners = [], reported = new WeakSet();
    const fail = error => {
        if (error && typeof error === 'object') { if (reported.has(error)) return; reported.add(error); }
        report(error);
    };
    const listen = (node, event, action) => { node.addEventListener(event, action); listeners.push(() => node.removeEventListener(event, action)); };
    const controlAuthority = (key, target) => narratorFields.includes(key) ? narratorConfigurationComponent(target) : authority(key);
    const refresh = () => {
        const target = identity(), values = {};
        const narratorComponent = narratorConfigurationComponent(target);
        for (const [component, selected] of Object.entries(fields)) {
            if (component !== 'global-config' && (target.state !== 'loaded' || !target.chatId)) continue;
            const view = read(component, { fields: selected, ...(component === 'global-config' ? {} : { chatId: target.chatId }) });
            if (view.scopeId !== (component === 'global-config' ? 'current' : target.chatId)) throw new Error('Agent configuration authority is not loaded.');
            Object.assign(values, view.value);
        }
        if (narratorComponent === 'global-config') Object.assign(values, resolveNarratorDefaults(values.narratorDefaults, narratorFields));
        const lookbackMode = values.routerLookbackSinceLastRun !== false ? 'since_last_run' : values.routerLookbackSinceLastUser ? 'since_last_user' : 'fixed';
        for (const [index, [, key, kind, mode]] of controls.entries()) {
            const node = nodes[index]; if (!node) continue;
            const reviewText = ['systemPromptTemplate', 'userPromptSuffix'].includes(key);
            const component = controlAuthority(key, target);
            node.disabled = isScheduleControlBusy(node) || !component || (component !== 'global-config' && target.state !== 'loaded') || (reviewText && Boolean(values.fullReviewStateMode));
            if (kind === 'portrait-npcs') node.disabled ||= Boolean(values.portraitAutoGenerateSceneView);
            if (reviewText) node.style.opacity = values.fullReviewStateMode ? '0.4' : '1';
            if (['text', 'number'].includes(kind) && [...editors.values()].some(editor => editor.isCurrent() && editor.hasPending(key))) continue;
            if (kind === 'position-role') {
                for (const option of node.options) option.selected = Number(option.value) === values[key]
                    && (values[key] !== 4 || Number(option.dataset.role) === values[AGENT_POSITION_ROLES[key]]);
            } else if (['checkbox', 'portrait-npcs', 'image-toggle'].includes(kind)) node.checked = Boolean(values[key]);
            else if (['rng-d100', 'rng-flag'].includes(kind)) node.checked = Boolean(values[key]);
            else if (kind === 'rng-mode') node.checked = rngMode(values) === mode;
            else if (kind === 'choice-radio') node.checked = values[key] === mode;
            else if (kind === 'choice-button') node.classList.toggle('active', values[key] === mode);
            else if (kind === 'lookback-mode') node.checked = lookbackMode === mode;
            else if (kind === 'force-off') node.style.display = values[key] ? '' : 'none';
            else if (kind === 'toggle') {
                node.textContent = values[key] ? '▶' : '⏸'; node.title = key === 'paused'
                    ? values[key] ? 'Resume Tracker' : 'Pause Tracker'
                    : values[key] ? 'Resume Agent (auto-runs paused)' : 'Pause Agent (skip auto-runs)';
                node.style.color = values[key] ? '#ffa500' : '';
            }
            else node.value = reviewText && values.fullReviewStateMode
                ? key === 'systemPromptTemplate' ? FULL_REVIEW_STATE_SYSTEM_PROMPT : FULL_REVIEW_USER_PROMPT_SUFFIX
                : String(values[key] ?? defaultTrackerPrompts[key] ?? '');
        }
        for (const [id, active] of [['rpg_tracker_lookback_numeric_row', !values.lookbackSinceLastUser],
            ['rpg_tracker_router_lookback_numeric_row', lookbackMode === 'fixed'], ['rt-agent-router-lookback-container', lookbackMode === 'fixed']]) {
            const row = root?.querySelector?.(`#${id}`); if (row) { row.style.opacity = active ? '1' : '0.35'; row.style.pointerEvents = active ? 'auto' : 'none'; }
        }
        for (const [id, key] of [['rpg_tracker_lore_injection_depth_container', 'loreInjectionPosition'], ['rpg_tracker_router_default_depth_container', 'routerDefaultPosition']]) {
            const row = root?.querySelector?.(`#${id}`); if (row) row.style.display = values[key] === 4 ? '' : 'none';
        }
        renderRuntimeStatus(root, { state: values });
        renderGeneralConfiguration(root, values);
        renderOnboardingRng(root, values);
        const relationship = root?.querySelector?.('#rt_onboarding_mod_npc_rel_bars');
        if (relationship) { relationship.checked = Boolean(values.npcRelationshipBars); relationship.disabled = !narratorComponent || isScheduleControlBusy(relationship); }
        syncLocationImageControls(values, { root, isBusy: isScheduleControlBusy,
            isPending: key => [...editors.values()].some(editor => editor.isCurrent() && editor.hasPending(key)) });
        const autoNpc = root?.querySelector?.('#rpg_tracker_portrait_auto_npcs');
        if (autoNpc) { autoNpc.disabled ||= values.npcPortraits === false; if (values.npcPortraits === false) autoNpc.checked = false; }
        const story = root?.querySelector?.('#rpg_tracker_portrait_story_lookback_row');
        if (story) { story.style.opacity = values.portraitUseStoryLookback ? '1' : '0.35'; story.style.pointerEvents = values.portraitUseStoryLookback ? 'auto' : 'none'; }
        const pollinations = root?.querySelector?.('#rpg_tracker_pollinations_group');
        if (pollinations) pollinations.style.display = values.portraitGeneratorSource === 'pollinations' ? '' : 'none';
        const nativeGroup = root?.querySelector?.('#rpg_tracker_native_group');
        if (nativeGroup) nativeGroup.style.display = values.portraitGeneratorSource === 'native' ? '' : 'none';
        const banner = root?.querySelector?.('#rt-agent-pause-banner'); if (banner) banner.textContent = values.routerPaused ? 'AGENT PAUSED' : '';
        const reviewNote = root?.querySelector?.('#rpg_tracker_full_review_note');
        if (reviewNote) reviewNote.style.display = values.fullReviewStateMode ? 'block' : 'none';
        const coreReset = root?.querySelector?.('#rpg_tracker_btn_reset_prompt');
        const promptPreview = root?.querySelector?.('#rpg_tracker_prompt_preview_note');
        if (promptPreview) promptPreview.hidden = target.state === 'loaded';
        if (coreReset) { coreReset.disabled = isScheduleControlBusy(coreReset) || Boolean(values.fullReviewStateMode) || target.state !== 'loaded'; coreReset.style.opacity = values.fullReviewStateMode ? '0.4' : '1'; }
        const consolidation = root?.querySelector?.('#rpg_world_progression_consolidate_interval_container');
        if (consolidation) consolidation.style.display = values.worldProgressionConsolidateEnabled ? '' : 'none';
        const depth = root?.querySelector?.('#rpg_world_progression_injection_depth_container');
        if (depth) depth.style.display = values.worldProgressionInjectionPosition === 4 ? '' : 'none';
    };
    const owner = component => {
        if (!editors.get(component)?.isCurrent()) editors.set(component, createEditor(component, {
            onError: fail, onSaved: detail => { refreshNativeAgentConfiguration(root); afterSaved(detail); },
        }));
        return editors.get(component);
    };
    for (const [index, [, key, kind, min, max, fallback]] of controls.entries()) {
        const node = nodes[index]; if (!node) continue;
        if (kind === 'text' || kind === 'number') {
            const stage = normalize => {
                if (node.disabled || (kind === 'number' && !normalize && !node.value.trim())) return;
                let value = node.value;
                if (kind === 'number') {
                    const number = parseInt(value, 10);
                    value = Math.max(min, Math.min(max, Number.isFinite(number) ? number : fallback));
                    if (normalize) node.value = String(value);
                }
                try {
                    owner(authority(key)).stage({ [key]: value, ...(PORTRAIT_TEXT_FIELDS.includes(key) ? { activePortraitPromptPresetId: '' } : {}) }, 600);
                    edits.version++;
                } catch (error) { fail(error); }
            };
            listen(node, 'input', () => stage(false));
            if (kind === 'number') listen(node, 'change', () => stage(true));
        } else listen(node, ['toggle', 'force-off', 'choice-button'].includes(kind) ? 'click' : 'change', async event => {
            if (node.disabled) return;
            if (['lookback-mode', 'choice-radio', 'rng-mode'].includes(kind) && !node.checked) return;
            if (['toggle', 'choice-button'].includes(kind)) event.stopPropagation();
            const target = identity(), fence = signal(), release = holdScheduleControl(node, fence); let editor;
            const checked = node.checked;
            try {
                if (key === 'fullReviewStateMode') {
                    await flush();
                    if (fence.aborted || identity().chatId !== target.chatId) return;
                }
                const component = controlAuthority(key, target);
                if (!component) return;
                editor = owner(component);
                const editDefaults = component === 'global-config' && narratorFields.includes(key);
                if (kind.startsWith('image-')) {
                    const value = kind === 'image-toggle' ? checked : node.value;
                    refresh();
                    await editor.transform(IMAGE_PREFERENCE_FIELDS, values => imagePreferenceChange(values, { key, value }));
                    return;
                }
                if (kind === 'portrait-npcs') {
                    refresh();
                    await editor.transform(PORTRAIT_PROMPT_READ_FIELDS, values => portraitPromptIntent(values, { type: 'include-npcs', enabled: checked }));
                    return;
                }
                if (kind.startsWith('rng-')) {
                    const intent = kind === 'rng-mode' ? { type: 'mode', value: min }
                        : kind === 'rng-d100' ? { type: 'd100', enabled: checked } : { type: 'flag', key, enabled: checked };
                    refresh();
                    if (editDefaults) await editor.transform(['narratorDefaults'], ({ narratorDefaults }) => ({
                        narratorDefaults: { ...narratorDefaults, ...rngConfigurationChange(narratorDefaults || {}, intent) },
                    }));
                    else await editor.transform(RNG_FIELDS, values => rngConfigurationChange(values, intent));
                    return;
                }
                const selected = node.selectedOptions?.[0];
                const changes = kind === 'position-role' ? { [key]: Number(selected?.value),
                    [AGENT_POSITION_ROLES[key]]: selected?.value === '4' ? Number(selected.dataset.role) : 0 }
                    : kind === 'lookback-mode' ? { routerLookbackSinceLastRun: min === 'since_last_run', routerLookbackSinceLastUser: min === 'since_last_user' }
                        : { [key]: ['choice-button', 'choice-radio'].includes(kind) ? min
                            : kind === 'force-off' ? false : kind === 'toggle' ? !read('global-config', { fields: [key] }).value[key] : kind === 'checkbox' ? checked : node.value };
                refresh();
                if (editDefaults) await editor.transform(['narratorDefaults'], ({ narratorDefaults }) => ({
                    narratorDefaults: { ...narratorDefaults, ...changes },
                }));
                else await editor.save(changes);
            }
            catch (error) { if (!editor || editor.isCurrent()) fail(error); }
            finally { release(); }
        });
    }
    for (const [index, [, key, value, title, confirmation]] of resets.entries()) {
        const node = nodes[controls.length + index]; if (!node) continue;
        listen(node, 'click', async () => {
            if (node.disabled) return;
            if (confirmation && !confirmReset(confirmation)) return;
            const release = holdScheduleControl(node, signal()); let editor;
            try {
                editor = owner(authority(key));
                let request = resetRequests.get(key);
                if (request?.editor !== editor || request.edits !== edits.version || (request.derived && !editor.hasPending(key))) {
                    request = { editor, derived: false, edits: edits.version }; resetRequests.set(key, request);
                }
                if (request.derived) await editor.flush();
                else if (PORTRAIT_TEXT_FIELDS.includes(key)) await editor.transform(PORTRAIT_PROMPT_READ_FIELDS, values => {
                    const changes = portraitPromptIntent(values, { type: 'reset', field: key }); request.derived = true; return changes;
                });
                else { editor.stage({ [key]: value }, 0); request.derived = true; await editor.flush(); }
                resetRequests.delete(key);
                if (editor.isCurrent()) notify(title);
            }
            catch (error) { if (!editor || editor.isCurrent()) fail(error); }
            finally { release(); }
        });
    }
    const record = { nodes, refresh, editors, resetRequests, edits, save: (component, values) => owner(component).save(values),
        transform: (component, selected, derive) => owner(component).transform(selected, derive), rebind: () => bindNativeAgentConfiguration(root,
        { identity, signal, read, createEditor, afterSaved, report, notify, confirmReset, flush }), dispose: () => listeners.forEach(remove => remove()) };
    bindings.set(root, record); refresh(); return record;
}

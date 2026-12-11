import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitControlRoomValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { KNOWN_TOGGLE_DEFAULTS, QUEST_POLICY_DEFAULTS } from './control-room-contract.js';
import { isEffectiveSectionEnabled } from '../extensions/multihog/src/state/section-enabled.js';
import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
import { onManagedMainChanged } from './main-prompt-slot.js';
import { commitNarratorDefaults } from './native-agent-configuration.js';
import { changeNarratorSectionDefault, narratorConfigurationComponent, readNarratorConfiguration } from './narrator-defaults.js';
const { syspromptModules: factoryOptions } = buildDefaultSettings();

const definitions = [
    ['#rt_onboarding_quests_enabled', 'quests'], ['#rt_onboarding_quests_deadlines', 'questsDeadlines'],
    ['#rt_onboarding_quests_frustration', 'questsFrustration'], ['#rt_onboarding_quests_show_archive', 'questsShowArchive'],
    ...['loot', 'random_events', 'resting', 'party_bench', 'dungeon_reality_and_hidden_mapping', 'cyoa_mode'].map(tag =>
        [`#rt_onboarding_mod_${tag}`, tag === 'cyoa_mode' ? 'CYOA_mode' : tag]),
];
const nativeDefinitions = [
    ...Object.keys(KNOWN_TOGGLE_DEFAULTS).map(key => [`#rpg_sysprompt_mod_${key.toLowerCase()}`, key]),
    ['#rpg_quests_deadlines', 'questsDeadlines'], ['#rpg_quests_frustration', 'questsFrustration'], ['#rpg_quests_show_archive', 'questsShowArchive'],
];
const mappingTag = 'dungeon_reality_and_hidden_mapping';
const mappingTitle = 'Builds persistent district-scale settlements and room-scale dungeons or significant interiors. Settlement buildings remain assets unless CreateAreaMap explicitly promotes them.';
export function readNarratorOptions({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const chat = identity(), component = narratorConfigurationComponent(chat);
    if (!component) return { available: false, values: {} };
    const campaign = readNarratorConfiguration(read, chat, ['syspromptModules', 'setup', 'npcRelationshipBars']);
    const catalog = chat.chatId ? read('global-config', { fields: ['syspromptSnippetDatabase'] }).value.syspromptSnippetDatabase || [] : [];
    const states = campaign.setup?.syspromptSnippetStates || {};
    const library = catalog.filter(row => row.origin === 'unlocked_base').map(row => ({ origin: row.origin, baseTag: row.baseTag,
        enabled: row.scope === 'global' ? row.globalEnabled === true : states[row.id] === true,
        _chatSetupMember: row.scope === 'global' || Object.hasOwn(states, row.id) }));
    const settings = { syspromptModules: { ...factoryOptions, ...campaign.syspromptModules }, customSyspromptLibrary: library,
        npcRelationshipBars: campaign.npcRelationshipBars };
    return { available: true, chatId: chat.chatId || '',
        locked: Object.fromEntries([...Object.keys(KNOWN_TOGGLE_DEFAULTS), 'relationship_tracking'].map(key => [key, library.some(row => row.baseTag === key && row._chatSetupMember)])),
        values: Object.fromEntries([
        ...Object.keys(KNOWN_TOGGLE_DEFAULTS).map(key => [key, isEffectiveSectionEnabled(key, settings)]),
        ['relationship_tracking', isEffectiveSectionEnabled('relationship_tracking', settings)],
        ...Object.keys(QUEST_POLICY_DEFAULTS).map(key => [key, settings.syspromptModules[key] === true]),
    ]) };
}
export function createNarratorOptionControl({ identity = getChatIdentity, signal = getChatViewSignal, flush = flushStateSaves,
    capture = captureUtilityEditorContext, assert = assertUtilityEditorContext, write = commitControlRoomValues,
    writeDefaults = commitNarratorDefaults, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal(); let pending, running = false;
    const component = narratorConfigurationComponent(target);
    const current = () => !!component && !fence.aborted && identity().state === target.state && identity().chatId === target.chatId;
    return { isCurrent: current, isBusy: () => running, async set(key, enabled) {
        if (!current() || running || typeof enabled !== 'boolean' || !Object.hasOwn({ ...KNOWN_TOGGLE_DEFAULTS, ...QUEST_POLICY_DEFAULTS }, key)) throw new Error('A loaded, non-overlapping narrator option is required.');
        if (pending && (pending.key !== key || pending.enabled !== enabled)) throw new Error('Retry the pending narrator change or reload.');
        running = true;
        try {
            if (component === 'global-config') {
                await writeDefaults(defaults => changeNarratorSectionDefault(defaults, key, enabled), { chatId: '', signal: fence });
                return { chatId: '', detached: !current() };
            }
            if (!pending) {
                await flush(); if (!current()) throw new Error('The narrator options campaign changed.');
                const context = capture({ globalFields: [] }); context.viewSignal = fence;
                if (context.chat?.chatId !== target.chatId) throw new Error('The narrator options campaign changed.');
                pending = { key, enabled, context, mutationId: mutationId(), operation: Object.hasOwn(QUEST_POLICY_DEFAULTS, key)
                    ? { type: 'quest-policy', key, enabled } : { type: 'section-enabled', key: `base:${key}`, enabled } };
            }
            assert(pending.context);
            const result = await write([pending.operation], { context: pending.context, mutationId: pending.mutationId });
            if (!current() || result.detached) return { ...result, detached: true };
            if (result.ok !== true || result.chatId !== target.chatId || ['global-config', 'campaign-config'].some(component => {
                const before = component === 'global-config' ? pending.context.globalView.revision : pending.context.campaignView.revision;
                return !Number.isSafeInteger(result.revisions?.[component]) || result.revisions[component] < before || result.revisions[component] > before + 1;
            })) throw new Error('Invalid narrator option acknowledgement. Reload before editing.');
            pending = null; return result;
        } finally { running = false; }
    } };
}
/** Native settings and onboarding share one captured writer per campaign view. */
export function createNarratorOptionViews({ read = readNarratorOptions, create = createNarratorOptionControl,
    report = (error, saved, phase) => globalThis.toastr?.error(error.message,
        phase === 'read' ? 'Narrator options unavailable' : saved ? 'Narrator option view failed' : 'Narrator option was not saved') } = {}) {
    const bindings = { native: new WeakMap(), onboarding: new WeakMap() }, configurations = new WeakMap(), records = new Set();
    let owner;
    const active = () => {
        const result = [];
        for (const ref of records) {
            const binding = ref.deref();
            if (!binding) { records.delete(ref); continue; }
            if (!binding.isCurrent()) continue;
            result.push(binding);
        }
        return result;
    };
    function refresh() {
        for (const binding of active()) {
            try { binding.refresh(); }
            catch (error) { binding.rows.forEach(({ node }) => { node.disabled = true; }); report(error, false, 'read'); }
        }
    }
    function bind(root, { surface = 'onboarding', onSaved } = {}) {
        if (!Object.hasOwn(bindings, surface)) throw new TypeError('Unknown narrator options surface.');
        const config = configurations.get(root) || {};
        if (onSaved) config[surface] = onSaved;
        configurations.set(root, config);
        const map = bindings[surface];
        const rows = (surface === 'native' ? nativeDefinitions : definitions).flatMap(([selector, key]) => [...root.querySelectorAll(selector)].map(node => ({ node, key })));
        const previous = map.get(root);
        if (previous?.isCurrent() && rows.length === previous.rows.length && rows.every((row, i) => row.node === previous.rows[i].node)) { previous.refresh(); return previous; }
        previous?.dispose(); if (!rows.length) return null;
        let view;
        try { view = read(); }
        catch (error) {
            rows.forEach(({ node }) => { node.disabled = true; });
            if (error.code !== 'STATE_NOT_READY') report(error, false, 'read');
            return null;
        }
        if (!view.available) { rows.forEach(({ node }) => { node.disabled = true; }); return null; }
        if (!owner?.isCurrent()) owner = create();
        const capturedOwner = owner, listeners = []; let disposed = false;
        const current = () => !disposed && root.isConnected !== false && capturedOwner.isCurrent();
        function paint() {
            if (!current()) return;
            const state = read(); if (!state.available || state.chatId !== view.chatId) throw new Error('The narrator options view changed.');
            const busy = capturedOwner.isBusy?.() === true;
            const scope = root.querySelector(surface === 'native' ? '#rpg_narrator_config_scope' : '#rt_onboarding_narrator_config_scope');
            if (scope) scope.textContent = state.chatId ? 'This chat' : 'Defaults for new chats';
            rows.forEach(({ node, key }) => {
                const locked = surface === 'native' && key !== mappingTag && state.locked?.[key] === true;
                node.checked = state.values[key] === true; node.disabled = busy || locked;
                if (surface === 'native') {
                    const label = node.closest?.('label');
                    if (label) label.title = key === mappingTag ? mappingTitle : locked ? 'Managed in Game Systems (unlocked) — edit it there instead.' : '';
                }
            });
            const quests = root.querySelector(surface === 'native' ? '#rpg_quests_options' : '#rt_onboarding_quest_options');
            const frustration = root.querySelector(surface === 'native' ? '#rpg_quests_frustration_wrap' : '#rt_onboarding_quests_frustration_wrap');
            if (quests) quests.style.display = state.values.quests ? 'flex' : 'none';
            if (frustration) frustration.style.display = state.values.questsDeadlines ? '' : 'none';
        }
        for (const { node, key } of rows) {
            const listener = async () => {
                if (!current() || capturedOwner.isBusy?.() || node.disabled) return;
                const enabled = Boolean(node.checked); let acknowledged = false;
                try {
                    const saving = capturedOwner.set(key, enabled);
                    // Restore canonical checks while all views wait for the same acknowledgement.
                    refresh();
                    const result = await saving; if (result.detached || !current()) return;
                    acknowledged = true; refresh(); await config[surface]?.(key, result, current);
                } catch (error) { if (current()) report(error, acknowledged); }
                finally { refresh(); }
            };
            node.addEventListener('change', listener); listeners.push(() => node.removeEventListener('change', listener));
        }
        const binding = { rows, isCurrent: current, refresh: paint, dispose() {
            disposed = true; listeners.forEach(remove => remove()); map.delete(root); records.delete(reference);
        } };
        const reference = new WeakRef(binding);
        map.set(root, binding); records.add(reference); paint(); return binding;
    }
    return { bind, refresh };
}
const optionViews = createNarratorOptionViews();
export const bindNarratorOptions = (root, options) => optionViews.bind(root, options);
export const bindNativeNarratorOptions = (root = globalThis.document, options = {}) => optionViews.bind(root, { ...options, surface: 'native' });
export const refreshNarratorOptionViews = () => optionViews.refresh();
onManagedMainChanged(refreshNarratorOptionViews);

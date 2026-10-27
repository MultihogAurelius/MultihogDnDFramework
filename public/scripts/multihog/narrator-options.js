import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitControlRoomValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { KNOWN_TOGGLE_DEFAULTS, QUEST_POLICY_DEFAULTS } from './control-room-contract.js';
import { isEffectiveSectionEnabled } from '../extensions/multihog/src/state/section-enabled.js';
import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
const { syspromptModules: factoryOptions } = buildDefaultSettings();

const definitions = [
    ['#rt_onboarding_quests_enabled', 'quests'], ['#rt_onboarding_quests_deadlines', 'questsDeadlines'],
    ['#rt_onboarding_quests_frustration', 'questsFrustration'], ['#rt_onboarding_quests_show_archive', 'questsShowArchive'],
    ...['loot', 'random_events', 'resting', 'party_bench', 'dungeon_reality_and_hidden_mapping', 'cyoa_mode'].map(tag =>
        [`#rt_onboarding_mod_${tag}`, tag === 'cyoa_mode' ? 'CYOA_mode' : tag]),
];
export function readNarratorOptions({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const chat = identity(); if (chat.state !== 'loaded' || !chat.chatId) return { available: false, values: {} };
    const campaign = read('campaign-config', { chatId: chat.chatId, fields: ['syspromptModules', 'setup'] });
    if (campaign.scopeId !== chat.chatId) throw new Error('The narrator options campaign changed.');
    const catalog = read('global-config', { fields: ['syspromptSnippetDatabase'] }).value.syspromptSnippetDatabase || [];
    const states = campaign.value.setup?.syspromptSnippetStates || {};
    const library = catalog.filter(row => row.origin === 'unlocked_base').map(row => ({ origin: row.origin, baseTag: row.baseTag,
        enabled: row.scope === 'global' ? row.globalEnabled === true : states[row.id] === true,
        _chatSetupMember: row.scope === 'global' || Object.hasOwn(states, row.id) }));
    const settings = { syspromptModules: { ...factoryOptions, ...campaign.value.syspromptModules }, customSyspromptLibrary: library };
    return { available: true, chatId: chat.chatId, values: Object.fromEntries([
        ...Object.keys(KNOWN_TOGGLE_DEFAULTS).map(key => [key, isEffectiveSectionEnabled(key, settings)]),
        ...Object.keys(QUEST_POLICY_DEFAULTS).map(key => [key, settings.syspromptModules[key] === true]),
    ]) };
}
export function createNarratorOptionControl({ identity = getChatIdentity, signal = getChatViewSignal, flush = flushStateSaves,
    capture = captureUtilityEditorContext, assert = assertUtilityEditorContext, write = commitControlRoomValues, mutationId = () => crypto.randomUUID() } = {}) {
    const target = identity(), fence = signal(); let pending, running = false;
    const current = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
    return { isCurrent: current, async set(key, enabled) {
        if (!current() || running || typeof enabled !== 'boolean' || !Object.hasOwn({ ...KNOWN_TOGGLE_DEFAULTS, ...QUEST_POLICY_DEFAULTS }, key)) throw new Error('A loaded, non-overlapping narrator option is required.');
        if (pending && (pending.key !== key || pending.enabled !== enabled)) throw new Error('Retry the pending narrator change or reload.');
        running = true;
        try {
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
const bindings = new WeakMap();
export function bindNarratorOptions(root, { read = readNarratorOptions, create = createNarratorOptionControl,
    onSaved = () => {}, report = (error, saved, phase) => globalThis.toastr?.error(error.message,
        phase === 'read' ? 'Narrator options unavailable' : saved ? 'Narrator option view failed' : 'Narrator option was not saved') } = {}) {
    const previous = bindings.get(root), rows = definitions.flatMap(([selector, key]) => [...root.querySelectorAll(selector)].map(node => ({ node, key })));
    if (previous?.isCurrent() && rows.length === previous.rows.length && rows.every((row, i) => row.node === previous.rows[i].node)) return previous;
    previous?.dispose(); if (!rows.length) return null;
    let view;
    try { view = read(); }
    catch (error) { rows.forEach(({ node }) => { node.disabled = true; }); report(error, false, 'read'); return null; }
    if (!view.available) { rows.forEach(({ node }) => { node.disabled = true; }); return null; }
    const owner = create(), listeners = []; let disposed = false, busy = false;
    const current = () => !disposed && root.isConnected !== false && owner.isCurrent();
    const refresh = () => {
        if (!current()) return;
        const state = read(); if (!state.available || state.chatId !== view.chatId) throw new Error('The narrator options view changed.');
        rows.forEach(({ node, key }) => { node.checked = state.values[key] === true; node.disabled = busy; });
        const quests = root.querySelector('#rt_onboarding_quest_options'), frustration = root.querySelector('#rt_onboarding_quests_frustration_wrap');
        if (quests) quests.style.display = state.values.quests ? 'flex' : 'none';
        if (frustration) frustration.style.display = state.values.questsDeadlines ? '' : 'none';
    };
    for (const { node, key } of rows) {
        const listener = async () => {
            if (!current() || busy || node.disabled) return;
            const enabled = Boolean(node.checked); let acknowledged = false, failure;
            try {
                busy = true; refresh();
                const result = await owner.set(key, enabled); if (result.detached || !current()) return;
                acknowledged = true; busy = false; refresh(); await onSaved(key, result, current);
            } catch (error) { failure = error; if (current()) report(error, acknowledged); }
            finally { busy = false; if (current()) { try { refresh(); } catch (error) { if (!failure) report(error, acknowledged); } } }
        };
        node.addEventListener('change', listener); listeners.push(() => node.removeEventListener('change', listener));
    }
    const binding = { rows, isCurrent: current, refresh, dispose() { disposed = true; listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, binding); refresh(); return binding;
}

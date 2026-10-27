import { appStateClient } from '../app-state-client.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { AGENT_CONNECTION_SETUPS } from '../extensions/multihog/src/state/connection-setups.js';
import { loadConnectionCatalog } from './connection-catalog-client.js';
import { createConnectionPreferences, readConnectionPreferences } from './connection-preferences.js';
import { onManagedMainChanged } from './main-prompt-slot.js';

const bindings = new WeakMap();
/** All first-party connection drawers share one acknowledged global owner and a names-only catalog. */
export function bindConnectionControls(root = globalThis.document, { read = readConnectionPreferences, create = createConnectionPreferences,
    catalog = loadConnectionCatalog, ready = () => appStateClient.startupReady, onReady = callback => appStateClient.onStartupReady(callback),
    signal = getChatViewSignal, subscribe = onManagedMainChanged,
    report = (error, saved) => globalThis.toastr?.error(error.message, saved ? 'Saved connection view failed' : 'Connection was not saved'),
    notify = result => globalThis.toastr?.success(`Applied ${result.sourceLabel} connection to ${result.appliedCount} other features.`, 'Connections & Models') } = {}) {
    const previous = bindings.get(root); if (previous) { previous.refresh(); return previous; }
    const owner = create(), listeners = [], signatures = new WeakMap();
    let data = null, loading = null, generation = 0, disposed = false, catalogError = false;
    const current = () => !disposed && root.isConnected !== false;
    const query = selector => root.querySelector(selector);
    const rows = AGENT_CONNECTION_SETUPS.map(definition => ({ definition, source: query(definition.ui.source),
        profile: query(definition.ui.profile), preset: query(definition.ui.preset), group: query(definition.ui.profileGroup) }));
    const combat = { enabled: query('#rpg_tracker_combat_profile_auto_switch'), profile: query('#rpg_combat_connection_profile'),
        preset: query('#rpg_combat_completion_preset'), group: query('#rpg_combat_profile_group') };
    const applySource = query('#rpg_connection_apply_all_source'), applyButton = query('#rpg_connection_apply_all_btn');
    const document = root.ownerDocument || root;
    const listen = (node, event, handler) => { if (node) { node.addEventListener(event, handler); listeners.push(() => node.removeEventListener(event, handler)); } };
    function option(value, label) { const node = document.createElement('option'); node.value = value; node.textContent = label; return node; }
    function fill(node, items, value, label, missing) {
        if (!node) return;
        const extra = value && !items.some(row => row.value === value) ? value : '';
        const signature = `${generation}:${label}:${extra}:${ready()}:${catalogError}`;
        if (signatures.get(node) !== signature) {
            node.replaceChildren(option('', data ? label : !ready() ? 'Finishing startup…' : catalogError ? 'Connections unavailable — focus to retry' : 'Loading connections…'));
            for (const row of items) node.appendChild(option(row.value, row.label));
            if (extra) node.appendChild(option(extra, `${missing} (${extra})`));
            signatures.set(node, signature);
        }
        node.value = value;
    }
    function refresh() {
        if (!current()) return;
        const values = read(), busy = owner.isBusy(), enabled = ready() && !!data && !busy;
        const profiles = (data?.profiles || []).map(row => ({ value: row.id, label: row.name }));
        const presets = (data?.completionPresets || []).map(value => ({ value, label: value }));
        for (const { definition: def, source, profile, preset, group } of rows) {
            const keys = def.settingsKeys, mode = values[keys.connectionSource] || 'default';
            if (source) {
                if (![...source.options].some(row => row.value === mode)) source.appendChild(option(mode, 'Unavailable source — choose Main API or Saved profile'));
                source.value = mode; source.disabled = !enabled;
            }
            fill(profile, profiles, values[keys.connectionProfileId] || '', '-- Select saved profile --', 'Unavailable saved profile');
            fill(preset, presets, values[keys.completionPresetId] || '', '-- Keep profile / current samplers --', 'Unavailable preset');
            // Keep failed catalog selectors focusable for an explicit retry, but never dispatch their changes.
            if (profile) profile.disabled = !ready() || busy;
            if (preset) preset.disabled = !ready() || busy;
            if (group) group.style.display = mode === 'profile' ? '' : 'none';
        }
        if (combat.enabled) { combat.enabled.checked = values.combatProfileAutoSwitch === true; combat.enabled.disabled = !enabled; }
        fill(combat.profile, profiles, values.combatConnectionProfileId || '', '-- Select saved profile --', 'Unavailable saved profile');
        fill(combat.preset, presets, values.combatCompletionPresetId || '', '-- Use Profile Preset --', 'Unavailable preset');
        if (combat.profile) combat.profile.disabled = !ready() || busy;
        if (combat.preset) combat.preset.disabled = !ready() || busy;
        if (combat.group) combat.group.style.display = values.combatProfileAutoSwitch ? '' : 'none';
        if (applySource) applySource.disabled = !enabled;
        if (applyButton) {
            const def = AGENT_CONNECTION_SETUPS.find(row => row.key === applySource?.value), keys = def?.settingsKeys;
            const validSource = keys && ['default', 'profile'].includes(values[keys.connectionSource]);
            const validProfile = keys && (values[keys.connectionSource] !== 'profile' || data?.profiles.some(row => row.id === values[keys.connectionProfileId]));
            const validPreset = keys && (!values[keys.completionPresetId] || data?.completionPresets.includes(values[keys.completionPresetId]));
            applyButton.disabled = !enabled || !validSource || !validProfile || !validPreset;
        }
    }
    async function reload() {
        if (!ready() || !current()) return;
        if (loading) return loading;
        loading = (async () => {
            try { const result = await catalog(); if (current()) { data = result; catalogError = false; generation++; } }
            catch { if (current()) { data = null; catalogError = true; generation++; } }
            finally { loading = null; if (current()) refresh(); }
        })();
        return loading;
    }
    async function save(node, key, value) {
        if (!current() || node.disabled || !data || !ready() || owner.isBusy()) return;
        const fence = signal(); let acknowledged = false, failure;
        try {
            const saving = owner.set(key, value); let viewError;
            try { refresh(); } catch (error) { viewError = error; }
            const result = await saving; if (result.detached || fence.aborted || !current()) return;
            acknowledged = true; if (viewError) throw viewError; refresh();
        } catch (error) { failure = error; if (!fence.aborted && current()) report(error, acknowledged); }
        finally { if (current() && !fence.aborted) { try { refresh(); } catch (error) { if (!failure) report(error, acknowledged); } } }
    }
    for (const { definition: def, source, profile, preset } of rows) {
        const keys = def.settingsKeys;
        listen(source, 'change', () => { void save(source, keys.connectionSource, source.value); });
        listen(profile, 'change', () => { void save(profile, keys.connectionProfileId, profile.value); });
        listen(preset, 'change', () => { void save(preset, keys.completionPresetId, preset.value); });
        for (const node of [profile, preset]) listen(node, 'focus', () => { void reload(); });
    }
    for (const [node, key] of [[combat.enabled, 'combatProfileAutoSwitch'], [combat.profile, 'combatConnectionProfileId'], [combat.preset, 'combatCompletionPresetId']]) {
        listen(node, 'change', () => { void save(node, key, node === combat.enabled ? node.checked : node.value); });
    }
    for (const node of [combat.profile, combat.preset]) listen(node, 'focus', () => { void reload(); });
    if (applySource) {
        const previousValue = applySource.value;
        applySource.replaceChildren(...AGENT_CONNECTION_SETUPS.map(row => option(row.key, row.label)));
        applySource.value = AGENT_CONNECTION_SETUPS.some(row => row.key === previousValue) ? previousValue : 'state_tracker';
        listen(applySource, 'change', refresh);
    }
    listen(applyButton, 'click', async () => {
        if (applyButton.disabled || owner.isBusy()) return;
        const fence = signal(); let acknowledged = false, failure;
        try {
            const saving = owner.applyAll(applySource.value); let viewError;
            try { refresh(); } catch (error) { viewError = error; }
            const result = await saving; if (result.detached || fence.aborted || !current()) return;
            acknowledged = true; if (viewError) throw viewError; refresh(); notify(result);
        } catch (error) { failure = error; if (!fence.aborted && current()) report(error, acknowledged); }
        finally { if (current() && !fence.aborted) { try { refresh(); } catch (error) { if (!failure) report(error, acknowledged); } } }
    });
    const releaseStartup = onReady(() => { void reload(); }), unsubscribe = subscribe(refresh);
    const binding = { refresh, reload, dispose() { disposed = true; releaseStartup(); unsubscribe(); listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, binding); refresh(); if (ready()) void reload(); return binding;
}
export function refreshConnectionControls(root = globalThis.document, { reloadCatalog = false } = {}) {
    const binding = bindings.get(root); if (reloadCatalog) return binding?.reload(); binding?.refresh();
}

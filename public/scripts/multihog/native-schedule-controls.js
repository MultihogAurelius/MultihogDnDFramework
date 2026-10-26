import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { WORLD_PREFERENCE_SCHEMA as world } from './world-panel-state.js';
import { EVOLUTION_PREFERENCE_SCHEMA as evolution } from './evolution-panel-state.js';
import { renderWorldScheduleStatus, renderEvolutionScheduleStatus, holdScheduleControl, isScheduleControlBusy } from './schedule-status.js';

const schemas = [world, evolution];
const fields = Object.fromEntries(['global-config', 'campaign-config', 'scheduler'].map(component =>
    [component, [...new Set(schemas.flatMap(schema => schema.fields[component] || []))]]));
const schemaFor = key => schemas.find(schema => Object.values(schema.fields).some(keys => keys.includes(key)));
const authorityFor = key => Object.keys(fields).find(component => fields[component].includes(key));
export function createNativeScheduleEditor(component, options = {}) {
    return createOwnedPreferenceEditor(component, { label: 'Schedule', fields,
        valid: (key, value) => schemaFor(key)?.valid(key, value),
        validGroup: (component, keys) => (!keys.some(key => key.startsWith('worldProgressionLastFired'))
            || ['worldProgressionLastFiredAtMinutes', 'worldProgressionLastFiredPeriodLabel', 'worldProgressionNextDueAtMinutes'].every(key => keys.includes(key)))
            && evolution.validGroup(component, keys),
        matches: (actual, expected, key) => (schemaFor(key)?.matches || Object.is)(actual, expected, key),
    }, options);
}

const controls = [
    ['rpg_world_progression_enabled', 'worldProgressionEnabled', 'checkbox'],
    ['rpg_world_progression_interval', 'worldProgressionIntervalHours', 'number', 1, Number.MAX_SAFE_INTEGER, 24],
    ['rpg_world_progression_locations_per_report', 'worldProgressionLocationsPerReport', 'number', 1, 12, 3],
    ['rpg_map_evolution_enabled', 'mapEvolutionEnabled', 'checkbox'],
    ['rpg_map_evolution_interval_hours', 'mapEvolutionIntervalHours', 'number', 1, 168, 8],
    ['rpg_map_evolution_onsite_interval_hours', 'mapEvolutionOnSiteIntervalHours', 'number', 0, 168, 1],
    ['rpg_map_evolution_onsite_interval_minutes', 'mapEvolutionOnSiteIntervalMinutes', 'number', 0, 59, 0],
    ['rpg_map_evolution_tick_scope', 'mapEvolutionTickScope', 'select'],
    ['rpg_map_evolution_tick_count', 'mapEvolutionTickCount', 'number', 0, 50, 2],
    ['rpg_map_evolution_tick_randomize', 'mapEvolutionTickRandomize', 'checkbox'],
];
const resets = [
    ['rpg_world_progression_reset_timeline', { worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '', worldProgressionNextDueAtMinutes: -1 }, 'World Progression'],
    ['rpg_map_evolution_reset_timeline', { mapEvolutionLastFiredBySite: {}, mapEvolutionNextDueBySite: {} }, 'Map Evolution'],
];
const bindings = new WeakMap();
export function refreshNativeScheduleControls(root = globalThis.document) { bindings.get(root)?.refresh(); }

/** Native settings are inputs to the same revisioned components, not a second mutable settings projection. */
export function bindNativeScheduleControls(root = globalThis.document, { identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent,
    createEditor = createNativeScheduleEditor, afterSaved = () => {},
    report = error => { console.error('[Multihog] Schedule preference save failed:', error); globalThis.toastr?.error(error.message, 'Schedule change was not saved'); },
    notify = title => globalThis.toastr?.info('Timeline reset. The next interval starts from the committed campaign time.', title),
    render = () => { renderWorldScheduleStatus(); renderEvolutionScheduleStatus(); },
} = {}) {
    const nodes = [...controls, ...resets].map(([id]) => root?.querySelector?.(`#${id}`));
    const previous = bindings.get(root);
    if (previous && nodes.every((node, index) => node === previous.nodes[index])) return previous;
    previous?.dispose();
    const editors = new Map(), listeners = [], reported = new WeakSet();
    const fail = error => {
        if (error && typeof error === 'object') { if (reported.has(error)) return; reported.add(error); }
        report(error);
    };
    const listen = (node, name, listener) => { node.addEventListener(name, listener); listeners.push(() => node.removeEventListener(name, listener)); };
    const pending = key => [...editors.values()].some(editor => editor.isCurrent() && editor.hasPending(key));
    const refresh = () => {
        const target = identity(); const values = {};
        for (const [component, selected] of Object.entries(fields)) {
            if (component !== 'global-config' && (target.state !== 'loaded' || !target.chatId)) continue;
            const view = read(component, { ...(component === 'global-config' ? {} : { chatId: target.chatId }), fields: selected });
            if (view.scopeId !== (component === 'global-config' ? 'current' : target.chatId)) throw new Error('The schedule authority is not loaded.');
            Object.assign(values, view.value);
        }
        for (const [index, [, key, kind]] of controls.entries()) {
            const node = nodes[index]; if (!node) continue;
            if (pending(key)) continue;
            node.disabled = isScheduleControlBusy(node) || (authorityFor(key) !== 'global-config' && target.state !== 'loaded');
            if (kind === 'checkbox') node.checked = Boolean(values[key]);
            else if (values[key] !== undefined) node.value = String(values[key]);
        }
        for (const node of nodes.slice(controls.length)) if (node) node.disabled = isScheduleControlBusy(node) || target.state !== 'loaded';
        const countRow = root?.querySelector?.('#rpg_map_evolution_n_row');
        const hint = root?.querySelector?.('#rpg_map_evolution_interval_selected_hint');
        if (countRow) countRow.style.display = values.mapEvolutionTickScope === 'active' ? 'none' : '';
        if (hint) hint.style.display = values.mapEvolutionTickScope === 'selected' ? '' : 'none';
    };
    const owner = component => {
        if (!editors.get(component)?.isCurrent()) editors.set(component, createEditor(component, {
            onError: fail, onSaved: () => { refresh(); render(); afterSaved(); },
        }));
        return editors.get(component);
    };
    for (const [index, [, key, kind, minimum, maximum, fallback]] of controls.entries()) {
        const node = nodes[index]; if (!node) continue;
        if (kind === 'number') {
            const stage = normalize => {
                if (!normalize && !node.value.trim()) return;
                const parsed = parseInt(node.value, 10), value = Math.max(minimum, Math.min(maximum, Number.isFinite(parsed) ? parsed : fallback));
                if (normalize) node.value = String(value);
                try { owner(authorityFor(key)).stage({ [key]: value }); } catch (error) { fail(error); }
            };
            listen(node, 'input', () => stage(false)); listen(node, 'change', () => stage(true));
        } else listen(node, 'change', async () => {
            if (node.disabled) return;
            const value = kind === 'checkbox' ? Boolean(node.checked) : node.value;
            const release = holdScheduleControl(node, signal());
            let editor;
            try { editor = owner(authorityFor(key)); await editor.save({ [key]: value }); }
            catch (error) { if (!editor || editor.isCurrent()) fail(error); }
            finally { release(); }
        });
    }
    for (const [index, [, values, title]] of resets.entries()) {
        const node = nodes[controls.length + index]; if (!node) continue;
        listen(node, 'click', async () => {
            if (node.disabled) return;
            const release = holdScheduleControl(node, signal());
            let editor;
            try { editor = owner('scheduler'); await editor.save(values); if (editor.isCurrent()) notify(title); }
            catch (error) { if (!editor || editor.isCurrent()) fail(error); }
            finally { release(); }
        });
    }
    const record = { nodes, refresh, dispose: () => listeners.forEach(remove => remove()) };
    bindings.set(root, record); refresh(); return record;
}

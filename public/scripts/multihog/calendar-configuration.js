import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { CALENDAR_FIELDS, validCalendarValue, calendarFormatChange } from './calendar-configuration-contract.js';

const definitions = [
    ['#rpg_time_24h_toggle', 'use24hTime', 'checkbox'], ['#rpg_time_ddmmyy_toggle', 'useDdMmYyFormat', 'checkbox'],
    ...['rt-cr', 'rt-onboarding'].flatMap(prefix => [
        [`#${prefix}-date-seg button`, 'useDdMmYyFormat', 'button', 'date'],
        [`#${prefix}-clock-seg button`, 'use24hTime', 'button', '24'],
        [`#${prefix}-start-date`, 'initialDate', 'text'], [`#${prefix}-start-time`, 'initialTime', 'text'],
    ]),
];
export function createCalendarConfiguration({ read = readStateComponent, identity = getChatIdentity,
    createEditor = options => createOwnedPreferenceEditor('scheduler', { label: 'Calendar',
        fields: { scheduler: CALENDAR_FIELDS }, valid: validCalendarValue }, options),
    report = error => globalThis.toastr?.error(error.message, 'Calendar settings were not saved') } = {}) {
    const bindings = new WeakMap(), roots = new Set(), nodeBindings = new WeakMap(), reported = new WeakSet();
    let editor;
    const fail = error => {
        if (error && typeof error === 'object') { if (reported.has(error)) return; reported.add(error); }
        report(error);
    };
    function refresh() {
        if (!roots.size) return;
        const target = identity(), loaded = target.state === 'loaded';
        const view = loaded ? read('scheduler', { chatId: target.chatId, fields: CALENDAR_FIELDS }) : null;
        if (view && view.scopeId !== target.chatId) throw new Error('The calendar scheduler authority changed.');
        const values = view?.value || {};
        for (const reference of [...roots]) {
            const root = reference.deref(); if (!root) { roots.delete(reference); continue; }
            for (const { node, key, kind, on } of bindings.get(root)?.nodes || []) {
                node.disabled = !loaded;
                if (kind === 'checkbox') node.checked = Boolean(values[key]);
                else if (kind === 'button') node.classList.toggle('active', node.dataset.value === (values[key] ? on : key === 'use24hTime' ? '12' : 'day'));
                else {
                    if (!editor?.isCurrent() || !editor.hasPending(key)) node.value = String(values[key] ?? (key === 'initialDate' ? 'Day 1' : '08:00 AM'));
                    if (key === 'initialDate') node.style.display = values.useDdMmYyFormat ? 'inline-block' : 'none';
                }
            }
        }
    }
    function owner() {
        if (!editor?.isCurrent()) editor = createEditor({ onSaved: refresh, onError: fail });
        return editor;
    }
    function bind(root = globalThis.document) {
        if (!root?.querySelectorAll) return null;
        const nodes = definitions.flatMap(([selector, key, kind, on]) => [...root.querySelectorAll(selector)].map(node => ({ node, key, kind, on })));
        const previous = bindings.get(root);
        if (previous && previous.nodes.length === nodes.length && nodes.every((row, i) => row.node === previous.nodes[i].node)) { refresh(); return previous; }
        previous?.dispose();
        const reference = new WeakRef(root), listeners = [];
        for (const { node, key, kind, on } of nodes) {
            const existing = nodeBindings.get(node);
            if (existing) { existing.count++; listeners.push(() => existing.release()); continue; }
            const event = kind === 'button' ? 'click' : kind === 'text' ? 'input' : 'change';
            const listener = () => {
                try {
                    if (kind === 'text') owner().stage({ [key]: node.value.trim() }, 600);
                    else {
                        const enabled = kind === 'checkbox' ? node.checked : node.dataset.value === on;
                        refresh();
                        void owner().transform(CALENDAR_FIELDS, values => calendarFormatChange(values, key, enabled)).catch(fail);
                    }
                } catch (error) { fail(error); }
            };
            const binding = { count: 1, release() {
                if (--binding.count === 0) { node.removeEventListener(event, listener); nodeBindings.delete(node); }
            } };
            nodeBindings.set(node, binding); node.addEventListener(event, listener); listeners.push(() => binding.release());
        }
        const record = { nodes, dispose() { for (const stop of listeners) stop(); roots.delete(reference); bindings.delete(root); } };
        bindings.set(root, record); roots.add(reference); refresh(); return record;
    }
    return { bind, refresh };
}
const calendar = createCalendarConfiguration();
export const bindCalendarConfiguration = root => calendar.bind(root);
export const refreshCalendarConfiguration = () => calendar.refresh();

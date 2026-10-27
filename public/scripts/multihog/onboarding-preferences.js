import { getChatViewSignal } from '../chat-state-client.js';
import { readCreatorPreferences } from './character-creator-state.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { validCreatorFormValue } from './character-creator-contract.js';

const controls = [
    ['#rt-onboarding-genre', 'onboardingGenre', 'choice'],
    ...['#rt-starting-level', '#rt-cr-level'].map(id => [id, 'onboardingLevel', 'level']),
    ...['#rt-onboarding-gear-tier', '#rt-cr-gear-tier'].map(id => [id, 'onboardingGearTier', 'choice']),
    ...['#rt-onboarding-combat-guide-cb', '#rt-cr-combat-guide-cb'].map(id => [id, 'onboardingUseCombatScalingGuide', 'checkbox']),
    ['#rt-onboarding-custom-instructions', 'onboardingCustomInstructions', 'text'],
    ['#rt-onboarding-player-card-cb', 'onboardingCreatePersona', 'checkbox'],
    ['#rt-onboarding-st-persona-cb', 'onboardingCreateSillyTavernPersona', 'checkbox'],
    ['#rt-onboarding-persona-words', 'onboardingPersonaWords', 'choice'],
    ['#rt-onboarding-persona-words-custom', 'onboardingPersonaWordsCustom', 'choice'],
];
const fields = [...new Set(controls.map(row => row[1]))];
export function createOnboardingPreferences({ read = readCreatorPreferences, signal = getChatViewSignal,
    createEditor = options => createOwnedPreferenceEditor('global-config', { label: 'Onboarding', fields: { 'global-config': fields }, valid: validCreatorFormValue }, options),
    report = error => globalThis.toastr?.error(error.message, 'Onboarding preferences were not saved') } = {}) {
    const bindings = new WeakMap(), records = new Set(), reported = new WeakSet();
    let editor;
    function active() {
        const result = [];
        for (const reference of records) {
            const binding = reference.deref();
            if (!binding?.isCurrent()) { records.delete(reference); continue; }
            result.push(binding);
        }
        return result;
    }
    function fail(error) {
        if (!active().length || error && typeof error === 'object' && reported.has(error)) return;
        if (error && typeof error === 'object') reported.add(error);
        report(error);
    }
    function owner() {
        if (!editor?.isCurrent()) editor = createEditor({ onSaved: ({ keys }) => {
            for (const binding of active()) { binding.refresh(); if (keys.includes('onboardingGenre')) binding.onGenreChanged(); }
        }, onError: fail });
        return editor;
    }
    function bind(root, { onGenreChanged = () => {} } = {}) {
        const nodes = controls.flatMap(([selector, key, kind]) => [...root.querySelectorAll(selector)].map(node => ({ node, key, kind })));
        const previous = bindings.get(root);
        if (previous?.isCurrent() && nodes.length === previous.nodes.length && nodes.every((row, i) => row.node === previous.nodes[i].node)) return previous;
        previous?.dispose(); if (!nodes.length) return null;
        const fence = signal(); let disposed = false;
        const listeners = [];
        const isCurrent = () => !disposed && !fence.aborted && root.isConnected !== false;
        function refresh() {
            if (!isCurrent()) return;
            const values = read(fields);
            for (const { node, key, kind } of nodes) {
                if (editor?.hasPending(key)) continue;
                if (kind === 'checkbox') node.checked = values[key] === true;
                else node.value = String(values[key] ?? '');
            }
            for (const genre of ['fantasy', 'realistic', 'scifi', 'horror']) {
                const group = root.querySelector(`.rt-${genre}-buttons`);
                if (group) group.style.display = genre === values.onboardingGenre ? 'flex' : 'none';
            }
            const words = root.querySelector('#rt-onboarding-persona-words-custom');
            if (words) words.style.display = values.onboardingPersonaWords === 'other' ? 'inline-block' : 'none';
        }
        for (const { node, key, kind } of nodes) {
            const event = kind === 'text' ? 'input' : 'change';
            const listener = () => {
                if (!isCurrent()) return;
                const value = kind === 'checkbox' ? Boolean(node.checked) : kind === 'level' ? node.value === 'none' ? 'none' : Number(node.value) : node.value;
                try {
                    if (kind === 'text') owner().stage({ [key]: value }, 600);
                    else void owner().save({ [key]: value }).catch(fail);
                } catch (error) { fail(error); }
            };
            node.addEventListener(event, listener); listeners.push(() => node.removeEventListener(event, listener));
        }
        const binding = { nodes, isCurrent, refresh, onGenreChanged, flush: () => editor?.flush() || Promise.resolve(),
            dispose() { disposed = true; listeners.forEach(remove => remove()); bindings.delete(root); records.delete(reference); } };
        const reference = new WeakRef(binding);
        bindings.set(root, binding); records.add(reference); refresh(); return binding;
    }
    return { bind, refresh: () => { for (const binding of active()) binding.refresh(); } };
}
const preferences = createOnboardingPreferences();
export const bindOnboardingPreferences = (...args) => preferences.bind(...args);
export const refreshOnboardingPreferences = root => preferences.refresh(root);

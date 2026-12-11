import { generateUuid } from './uuid.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, commitGlobalValues, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { CREATOR_FORM_FIELDS, validCreatorFormValue, validCreatorPresets } from './character-creator-contract.js';
import { upsertCharacterCreatorPreset } from '../extensions/multihog/src/features/character-creator/presets.js';
const forms = new WeakMap();
export function saveCharacterCreatorValues(panel, values) {
    let editor = forms.get(panel);
    if (!editor?.isCurrent()) { editor = createOwnedPreferenceEditor('global-config', { label: 'Character Creator',
        fields: { 'global-config': CREATOR_FORM_FIELDS }, valid: validCreatorFormValue, matches: (a, b) => JSON.stringify(a) === JSON.stringify(b) }); forms.set(panel, editor); }
    return editor.save(values);
}
export async function createCharacterPresetEditor({ flush = flushStateSaves, read = readStateComponent, write = commitGlobalValues,
    signal = getChatViewSignal(), mutationId = generateUuid, createId = generateUuid } = {}) {
    await flush(); if (signal.aborted) throw new Error('The character preset view changed.');
    const view = read('global-config', { fields: ['characterCreatorPresets'] });
    const presets = structuredClone(view.value.characterCreatorPresets || []); let pending, running = false, completed = false;
    return { presets,
        async submit(operation) {
            if (signal.aborted || running || completed) throw new Error('The character preset editor is no longer writable.');
            const fingerprint = JSON.stringify(operation);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original pending character preset change or reload.');
            if (!pending) {
                let result;
                if (operation.type === 'save') result = upsertCharacterCreatorPreset(presets, operation.name, structuredClone(operation.data), createId);
                else if (operation.type === 'delete' && presets.some(row => row.id === operation.id)) result = { presets: presets.filter(row => row.id !== operation.id), preset: presets.find(row => row.id === operation.id) };
                else throw new TypeError('Choose an existing preset ID or save a named form.');
                if (!validCreatorPresets(result.presets)) throw new TypeError('Use valid character forms and at most 32 presets / 2 MB.');
                pending = { fingerprint, result, values: { characterCreatorPresets: result.presets }, options: { expectedRevision: view.revision, mutationId: mutationId() } };
            }
            running = true;
            try {
                const result = await write(pending.values, pending.options);
                if (signal.aborted) return { detached: true };
                if (result?.scopeId !== 'current' || result.component !== 'global-config' || !Number.isSafeInteger(result.revision)
                    || result.revision < view.revision || result.revision > view.revision + 1
                    || JSON.stringify(result.value?.characterCreatorPresets) !== JSON.stringify(pending.values.characterCreatorPresets)) throw new Error('Invalid character preset acknowledgement. Reload before editing.');
                completed = true; return { ...pending.result, detached: false };
            } finally { running = false; }
        },
    };
}

import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { CONNECTION_PREFERENCE_FIELDS, validConnectionPreference, copiedConnectionPreferences } from './connection-preferences-contract.js';

export function readConnectionPreferences({ read = readStateComponent } = {}) {
    return read('global-config', { fields: CONNECTION_PREFERENCE_FIELDS }).value;
}
/** Every drawer shares this global owner; exact retries do not re-stage an acknowledged choice. */
export function createConnectionPreferences({ create = createOwnedPreferenceEditor } = {}) {
    let editor, pending, busy = false;
    function owner() {
        if (!editor?.isCurrent()) {
            if (pending) throw new Error('The pending connection view changed. Reload before editing.');
            editor = create('global-config', { label: 'Connections', fields: { 'global-config': CONNECTION_PREFERENCE_FIELDS }, valid: validConnectionPreference });
        }
        return editor;
    }
    async function perform(intent) {
        if (busy) throw new Error('Wait for the pending connection change.');
        if (pending && JSON.stringify(pending.intent) !== JSON.stringify(intent)) throw new Error('Retry the pending connection change or reload.');
        const owned = owner(); busy = true;
        try {
            if (pending) await owned.flush();
            else {
                pending = { intent: structuredClone(intent) };
                if (intent.type === 'set') await owned.save({ [intent.key]: intent.value });
                else await owned.transform(CONNECTION_PREFERENCE_FIELDS, values => {
                    const copied = copiedConnectionPreferences(values, intent.sourceKey); pending.result = copied.result; return copied.values;
                });
            }
            const result = pending.result; pending = null;
            return { ...result, detached: !owned.isCurrent() };
        } catch (error) {
            if (!CONNECTION_PREFERENCE_FIELDS.some(key => owned.hasPending(key))) pending = null;
            throw error;
        } finally { busy = false; }
    }
    return { isBusy: () => busy,
        set(key, value) { if (!validConnectionPreference(key, value)) return Promise.reject(new TypeError('A valid owning connection choice is required.')); return perform({ type: 'set', key, value }); },
        applyAll(sourceKey) { return perform({ type: 'apply-all', sourceKey }); } };
}

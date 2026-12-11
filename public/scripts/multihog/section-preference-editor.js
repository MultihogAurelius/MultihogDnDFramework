import { generateUuid } from './uuid.js';
import { readStateComponent, commitGlobalValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { SECTION_FIELDS, validSectionPreference } from './section-preferences.js';

/** One modal owns a detached document and exact retry envelope, never the settings facade. */
export function createSectionPreferenceEditor({ read = readStateComponent, write = commitGlobalValues,
    signal = getChatViewSignal(), mutationId = generateUuid } = {}) {
    let view = read('global-config', { fields: SECTION_FIELDS }), pending = null, running = false;
    const assertCurrent = () => { if (signal.aborted) throw new Error('The section editor campaign changed. Reopen it.'); };
    return {
        value: structuredClone(view.value),
        async save(values) {
            assertCurrent();
            if (running) throw new Error('A section save is already running.');
            if (!values || !Object.keys(values).length || Object.entries(values).some(([key, value]) => !validSectionPreference(key, value))) {
                throw new TypeError('Valid owning section fields are required.');
            }
            const fingerprint = JSON.stringify(values);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original pending section change or reload.');
            pending ||= { values: structuredClone(values), fingerprint, options: { expectedRevision: view.revision, mutationId: mutationId() } };
            running = true;
            try {
                const result = await write(pending.values, pending.options);
                assertCurrent();
                if (result?.scopeId !== 'current' || result.component !== 'global-config' || !Number.isSafeInteger(result.revision)
                    || result.revision < view.revision || result.revision > view.revision + 1
                    || Object.entries(pending.values).some(([key, value]) => JSON.stringify(result.value?.[key]) !== JSON.stringify(value))) {
                    throw new Error('Invalid section save acknowledgement. Reload before editing.');
                }
                view = result; pending = null; return result;
            } finally { running = false; }
        },
    };
}

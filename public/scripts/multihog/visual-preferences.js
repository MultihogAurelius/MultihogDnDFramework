import { readStateComponent, commitGlobalValues } from '../extensions/multihog/src/state/sqlite-state-store.js';

const owned = new Set(['pollinationsModel', 'portraitSkipPromptDialog', 'portraitAutoGenerateSceneView', 'portraitRegenerateVisitedLocations']);

/** One inspected preference editor; rejected writes stop its queue, not rebase it. */
export function createVisualPreferencesEditor(fields) {
    if (!Array.isArray(fields) || !fields.length || fields.some(field => !owned.has(field))) throw new TypeError('Explicit visual preference fields are required.');
    let view = readStateComponent('global-config', { fields });
    let tail = Promise.resolve();
    return {
        value: view.value,
        commit(values) {
            if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length
                || Object.keys(values).some(field => !fields.includes(field))
                || Object.entries(values).some(([field, value]) => field === 'pollinationsModel'
                    ? typeof value !== 'string' || !value.trim() || value.length > 100 : typeof value !== 'boolean')) {
                return Promise.reject(new TypeError('Valid owning visual preference values are required.'));
            }
            const captured = { ...values };
            const pending = tail.then(async () => {
                const result = await commitGlobalValues(captured, { expectedRevision: view.revision });
                view = { ...view, revision: result.revision, value: { ...view.value, ...captured } };
                return result;
            });
            tail = pending;
            return pending;
        },
    };
}

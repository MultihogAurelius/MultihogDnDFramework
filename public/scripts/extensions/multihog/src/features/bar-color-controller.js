import { commitGlobalValues, readStateComponent } from '../state/sqlite-state-store.js';

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/** A color picker edits a detached draft; only explicit Apply/Reset writes. */
export function createBarColorController(barId, { read = readStateComponent, commit = commitGlobalValues } = {}) {
    if (typeof barId !== 'string' || !barId || barId.length > 256) throw new TypeError('A bounded bar ID is required.');
    const view = read('global-config', { fields: ['barColors'] });
    let finished = false;
    let saving = false;
    return {
        initial: clone(view.value.barColors?.[barId]),
        cancel() { if (!saving) finished = true; },
        async apply(config) {
            if (finished || saving) throw new Error('The color editor is closed or saving.');
            if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config)
                || !['solid', 'gradient', 'dynamic'].includes(config.mode))) throw new TypeError('Invalid bar color configuration.');
            const barColors = { ...(view.value.barColors || {}) };
            if (config === undefined) delete barColors[barId];
            else barColors[barId] = clone(config);
            saving = true;
            try {
                const result = await commit({ barColors }, { expectedRevision: view.revision });
                finished = true;
                return result;
            } finally { saving = false; }
        },
    };
}

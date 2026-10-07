import { commitGlobalValues, readStateComponent } from '../state/sqlite-state-store.js';
import { normalizeDisplayGroups } from './display-groups.js';

const FIELDS = Object.freeze(['displayGroups', 'displayGroupsEnabled', 'displayGroupsShowGaps', 'customFields']);
const OPTIONS = new Set(['displayGroupsEnabled', 'displayGroupsShowGaps']);
const copy = value => JSON.parse(JSON.stringify(value));

/** One editor owns detached commands, never the mutable global settings facade. */
export function createDisplayGroupController({ read = readStateComponent, commit = commitGlobalValues } = {}) {
    let view = read('global-config', { fields: FIELDS });
    let queue = Promise.resolve();
    let failure = null;
    let closed = false;
    const snapshot = () => Object.freeze({ revision: view.revision, value: {
        ...copy(view.value), displayGroups: normalizeDisplayGroups(view.value.displayGroups),
    } });
    return {
        snapshot,
        flush: () => queue,
        close: () => { closed = true; },
        dispatch(command) {
            const captured = copy(command);
            const next = queue.then(async () => {
                if (failure) throw failure;
                if (closed) throw new Error('The Display Groups editor is closed.');
                const groups = normalizeDisplayGroups(view.value.displayGroups);
                let values;
                if (captured.type === 'set-option') {
                    if (!OPTIONS.has(captured.key) || typeof captured.value !== 'boolean') throw new TypeError('Invalid Display Groups option.');
                    values = { [captured.key]: captured.value };
                } else if (captured.type === 'upsert-group') {
                    const group = normalizeDisplayGroups([captured.group])[0];
                    if (!group) throw new TypeError('A named Display Group with at least one eligible member is required.');
                    const index = groups.findIndex(item => item.id === group.id);
                    if (captured.create === true) {
                        if (index >= 0) throw new Error('This Display Group already exists.');
                        if (groups.length >= 50) throw new Error('At most 50 Display Groups can be stored.');
                        groups.push(group);
                    } else {
                        if (index < 0) throw new Error('The inspected Display Group no longer exists.');
                        groups[index] = group;
                    }
                    const normalized = normalizeDisplayGroups(groups);
                    if (JSON.stringify(normalized) !== JSON.stringify(groups)) throw new Error('A module cannot belong to two Display Groups.');
                    values = { displayGroups: normalized };
                } else {
                    const index = groups.findIndex(group => group.id === captured.id);
                    if (index < 0) throw new Error('The inspected Display Group no longer exists.');
                    if (captured.type === 'delete-group') groups.splice(index, 1);
                    else if (captured.type === 'set-group-enabled' && typeof captured.enabled === 'boolean') groups[index].enabled = captured.enabled;
                    else throw new TypeError('Invalid Display Groups command.');
                    values = { displayGroups: groups };
                }
                const acknowledged = await commit(values, { expectedRevision: view.revision });
                view = { revision: acknowledged.revision, value: { ...view.value, ...acknowledged.value } };
                return snapshot();
            });
            // A rejected command cannot silently rebase later queued edits.
            queue = next.catch(error => { failure = error; throw error; });
            return queue;
        },
    };
}

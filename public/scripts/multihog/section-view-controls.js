import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { validFullViewSections } from './general-configuration-contract.js';

export function readSectionRenderType(tag, { read = readStateComponent } = {}) {
    const rows = read('global-config', { fields: ['trackerModuleDatabase'] }).value.trackerModuleDatabase || [];
    return rows.find(row => row.tag?.toUpperCase() === tag)?.renderType || tag;
}
export function createFullViewControl({ create = createOwnedPreferenceEditor } = {}) {
    const editor = create('global-config', { label: 'Section view', fields: { 'global-config': ['fullViewSections'] },
        valid: (_key, value) => validFullViewSections(value), matches: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
    return { isCurrent: editor.isCurrent, async toggle(tag) {
        if (!validFullViewSections([tag])) throw new TypeError('A bounded section tag is required.');
        await editor.transform(['fullViewSections'], values => {
            const current = values.fullViewSections || [];
            return { fullViewSections: current.includes(tag) ? current.filter(item => item !== tag) : [...current, tag] };
        });
    } };
}

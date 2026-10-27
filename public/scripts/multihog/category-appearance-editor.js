import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { readStateComponent, commitGlobalValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { categoryAppearanceDefaults, validCategoryAppearance } from './module-editor-contract.js';

/** Opening a category creates no setting; only edits enter the owning global queue. */
export function createCategoryAppearanceEditor(tag, { read = readStateComponent, create = createOwnedPreferenceEditor,
    write = commitGlobalValues, onSaved = () => {}, onError = () => {} } = {}) {
    const view = read('global-config', { fields: ['categoryRenderOptions'] });
    let revision = view.revision;
    const catalog = structuredClone(view.value.categoryRenderOptions || {});
    const draft = { ...categoryAppearanceDefaults(tag), ...catalog[tag] };
    if (!validCategoryAppearance({ [tag]: draft })) throw new TypeError('A valid category identity and appearance are required.');
    const editor = create('global-config', { label: 'Category appearance', fields: { 'global-config': ['categoryRenderOptions'] },
        valid: (key, value) => key === 'categoryRenderOptions' && validCategoryAppearance(value), matches: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
    { onSaved, onError, read: (...args) => {
        const current = read(...args);
        if (current.scopeId !== 'current' || current.revision !== revision) throw new Error('The inspected category appearance changed. Reopen its editor.');
        return current;
    }, global: async (values, options) => { const result = await write(values, options); revision = result.revision; return result; } });
    return { draft, stage() { catalog[tag] = structuredClone(draft); editor.stage({ categoryRenderOptions: catalog }, 600); }, flush: () => editor.flush() };
}

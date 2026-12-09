import { describe, expect, test } from '@jest/globals';
import { prepareLorebookCleanup, selectLorebookCleanupCandidates } from '../src/multihog/lorebook-cleanup.js';

const defaultFields = [{ key: 'Species', value: 'Human' }];
function prepare(args, { contents = {}, fieldsById = {}, hasMapById = {}, categories = {}, readIds = ['NPC:1', 'NPC:2'], selected = ['NPC:1', 'NPC:2'] } = {}) {
    const content = { 'NPC:1': '[Day 2, 10:00] Captain.', 'NPC:2': '[Day 3] Captain of the same watch.', ...contents };
    const fields = { 'NPC:1': defaultFields, 'NPC:2': defaultFields, ...fieldsById };
    return prepareLorebookCleanup({ args, candidates: selected.map(id => ({ id, revision: 1 })),
        catalog: Object.keys(content).map(id => ({ id, category: categories[id] || 'NPC' })), readIds: new Set(readIds),
        lore: { readEntries(ids) { return ids.map(id => ({ id, hasMap: Boolean(hasMapById[id]), fields: fields[id] || [], entry: { content: content[id] } })); } } });
}

describe('bounded cleanup mutation policy', () => {
    test('candidate thresholds ignore unmapped metadata and bound batch size', () => {
        const rows = [{ id: 'LOC:1', revision: 2, content: 'Small.' },
            { id: 'NPC:2', revision: 3, content: 'Visible'.repeat(1000) }];
        expect(selectLorebookCleanupCandidates(rows, {})).toEqual([{ id: 'LOC:1', revision: 2 }, { id: 'NPC:2', revision: 3 }]);
        expect(selectLorebookCleanupCandidates(rows, { routerCleanupUseThreshold: true })).toEqual([{ id: 'NPC:2', revision: 3 }]);
        expect(selectLorebookCleanupCandidates(rows, {}, ['LOC:1'])).toEqual([{ id: 'LOC:1', revision: 2 }]);
        expect(() => selectLorebookCleanupCandidates(rows, {}, ['NPC:999'])).toThrow(expect.objectContaining({ code: 'LORE_SCOPE_CONFLICT' }));
        expect(() => selectLorebookCleanupCandidates(Array.from({ length: 257 }, (_, index) => ({ id: `NPC:${index}`, content: 'x' })),
            { routerCleanupUseThreshold: false })).toThrow(expect.objectContaining({ code: 'AGENT_PLAN_TOO_LARGE' }));
    });

    test('consolidates inspected same-category duplicates cleanly while retaining a source time anchor', () => {
        const operations = prepare({ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2'], content: '[Day 3] Captain of the watch.' }] });
        expect(operations).toEqual([{ op: 'consolidate', survivorId: 'NPC:1', targetIds: ['NPC:2'],
            content: '[Day 3] Captain of the watch.' }]);
    });

    test.each([
        [{ rewrite: [{ id: 'NPC:1', content: 'No time anchor.' }] }, {}],
        [{ rewrite: [{ id: 'NPC:1', content: '' }] }, {}],
        [{ rewrite: [{ id: 'NPC:1', content: '[Day 2, 10:00] Captain.' }] }, { readIds: [] }],
        [{ rewrite: [{ id: 'NPC:2', content: '[Day 3] Captain.' }] }, { selected: ['NPC:1'] }],
        [{ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2'], content: '[Day 3] Captain.' }] }, { categories: { 'NPC:2': 'EVENT' } }],
        [{ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2'], content: '[Day 3] Captain.' }] }, { hasMapById: { 'NPC:2': true } }],
        [{ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2'], content: '[Day 3] Captain.' }] }, { fieldsById: { 'NPC:2': [{ key: 'Species', value: 'Elf' }] } }],
        [{ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:1'], content: '[Day 3] Captain.' }] }, {}],
        [{ consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2', 'NPC:2'], content: '[Day 3] Captain.' }] }, {}],
        [{ rewrite: [{ id: 'NPC:1', content: '[Day 2, 10:00] Captain.' }], consolidate: [{ survivor: 'NPC:1', targets: ['NPC:2'], content: '[Day 3] Captain.' }] }, {}],
    ])('rejects unsafe or uninspected cleanup %#', (args, options) => {
        expect(() => prepare(args, options)).toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });

    test('does not invent dates when the original has no time anchors', () => {
        expect(prepare({ rewrite: [{ id: 'NPC:1', content: 'Watch captain.' }] }, { contents: { 'NPC:1': 'Captain of the watch.' } }))
            .toEqual([{ op: 'replace', id: 'NPC:1', content: 'Watch captain.' }]);
    });
});

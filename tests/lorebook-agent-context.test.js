import { describe, expect, jest, test } from '@jest/globals';
import { composeLorebookAgentContext, lorebookVisibleContent, scopedActiveLoreIds,
    searchLorebookVisibleBodies, visibleLorebookCatalog } from '../src/multihog/lorebook-agent-context.js';
import { buildKeyringText } from '../public/scripts/extensions/multihog/src/state/lorebook-keyring.js';

const catalog = [
    { id: 'NPC:1', category: 'NPC', label: 'Sera', keys: ['Captain Venn'], book: 'People' },
    { id: 'LOC:2', category: 'LOC', label: 'Old Ward', keys: ['Ward'], book: 'Places' },
    { id: 'NPC:3', category: 'NPC', label: 'Ivo', keys: ['Pilot'], book: 'People' },
    { id: 'WORLD:4', category: 'WORLD', label: 'Hidden seed', keys: ['Secret'], book: 'Renamed seed archive', isSkeleton: true },
];
function repository(content = {}) {
    return { readEntries: jest.fn(ids => ids.map(id => {
        const metadata = catalog.find(row => row.id === id);
        return { ...metadata, entry: { uid: Number(id.split(':')[1]), comment: metadata.label,
            content: content[id] || `Visible body of ${id}` } };
    })) };
}

describe('committed Lorebook Agent context', () => {
    test('mixed books and misleading suffixes never hide ordinary canon or reveal seeds', () => {
        const ordinary = { id: 'NPC:5', book: 'World_Skeleton', label: 'Real captain', category: 'NPC', keys: ['Captain'] };
        const visible = visibleLorebookCatalog([...catalog, ordinary]);
        expect(visible.map(row => row.id)).toContain('NPC:5');
        expect(visible.map(row => row.id)).not.toContain('WORLD:4');
        expect(buildKeyringText([...catalog, ordinary])).toContain('NPC:5 | Real captain | Captain');
        expect(buildKeyringText([...catalog, ordinary])).not.toContain('Hidden seed');
    });
    test('active, keyword and pinned IDs form one scoped pool; every inactive entry stays in the catalog', () => {
        const visible = visibleLorebookCatalog(catalog);
        const scope = { activeRouterKeys: ['NPC:1', 'NPC:1', 'NPC:999'], keywordActivatedKeys: ['NPC:1'],
            pinnedRouterKeys: ['LOC:2', 'WORLD:4'] };
        const lore = repository();
        const before = structuredClone(scope);
        const result = composeLorebookAgentContext({ lore, catalog: visible, scope, settings: {}, messages: [] });
        expect(scopedActiveLoreIds(scope, visible)).toEqual(['NPC:1', 'LOC:2']);
        expect(lore.readEntries).toHaveBeenCalledTimes(1);
        expect(lore.readEntries).toHaveBeenCalledWith(['NPC:1', 'LOC:2']);
        expect(result.activeMemory).toContain('LOC:2');
        expect(result.activeMemory).not.toContain('NPC:1');
        expect(result.newlyActivated).toContain('NPC:1');
        expect(result.unpinnedCount).toBe(1);
        expect(buildKeyringText(catalog, result.activeIds)).toBe('[NPC]\nNPC:3 | Ivo | Pilot');
        expect(scope).toEqual(before);
    });

    test('structured entity fields format into visible active memory without private map leakage', () => {
        const result = composeLorebookAgentContext({
            lore: {
                readEntries: jest.fn(ids => ids.map(id => ({
                    id,
                    category: 'NPC',
                    entry: { uid: 1, comment: 'Sera', content: 'Chronicle entry.' },
                    fields: [{ key: 'Species', value: 'Human' }, { key: 'Personality', value: 'Guarded' }],
                }))),
            },
            catalog,
            scope: { activeRouterKeys: ['NPC:1'] },
            settings: {},
            messages: [],
        });
        expect(result.activeMemory).toContain('Species: Human');
        expect(result.activeMemory).toContain('Chronicle entry.');
        expect(lorebookVisibleContent('Chronicle entry.', [{ key: 'Species', value: 'Human' }]))
            .toBe('Species: Human\n\nChronicle entry.');
    });

    test('current PC mechanics, quests and time are read every pass without persistence seed stamps', () => {
        const settings = { currentMemo: '[TIME]Noon, Day 3[/TIME]\n[QUESTS]Find Sera.[/QUESTS]\n[CHARACTER]Equipped: new boots[/CHARACTER]' };
        const before = structuredClone(settings);
        const args = { lore: repository(), catalog: [], scope: {}, settings, messages: [] };
        expect(composeLorebookAgentContext(args).context).toContain('Equipped: new boots');
        settings.currentMemo = settings.currentMemo.replace('new boots', 'steel boots');
        const context = composeLorebookAgentContext(args).context;
        expect(context).toContain('steel boots');
        expect(context).toContain('Noon, Day 3');
        expect(context).toContain('Find Sera.');
        expect(Object.keys(settings)).toEqual(Object.keys(before));
    });

    test.each([false, true])('only an enabled current mapped root is excluded from the cap (enabled: %s)', enabled => {
        const map = { version: 3, site: 'Old Ward', kind: 'SETTLEMENT',
            areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', geometry: ['Quiet.'], connections: [] }], assets: [] };
        const lore = {
            ...repository({ 'LOC:2': 'Public ward.' }),
            getMap: jest.fn(id => (id === 'LOC:2' ? { document: map } : null)),
        };
        const result = composeLorebookAgentContext({ lore, catalog,
            scope: { activeRouterKeys: ['NPC:1', 'LOC:2'] }, settings: { enabled },
            messages: [{ is_user: false, mes: 'The party enters.\n\n(Location: Malarkey :: Old Ward :: Square)' }] });
        expect(result.unpinnedCount).toBe(enabled ? 1 : 2);
        expect(result.context).toContain('Malarkey :: Old Ward :: Square');
        expect(result.context.includes('## MAPPED SITE')).toBe(enabled);
        expect(result.activeMemory).not.toContain('geometry');
        expect(result.activeMemory).toContain('Public ward.');
    });

    test('explicit body searches include structured fields and exclude out-of-scope rows and relational maps', () => {
        const lore = {
            readEntries: jest.fn(ids => ids.map(id => ({
                id,
                fields: [{ key: 'Overview', value: 'Historic river crossing.' }],
                entry: { uid: 2, comment: 'Old Ward', content: 'A café beside the river.' },
            }))),
            searchEntries: jest.fn(() => [{ id: 'LOC:2' }, { id: 'NPC:999' }]),
        };
        const visible = visibleLorebookCatalog(catalog);
        expect(searchLorebookVisibleBodies(lore, visible, 'hidden-coordinate')).toEqual([]);
        expect(searchLorebookVisibleBodies(lore, visible, 'caf')).toEqual([
            { id: 'LOC:2', label: 'Old Ward', excerpt: 'Historic river crossing.\n\nA café beside the river.' },
        ]);
        expect(lore.searchEntries).toHaveBeenLastCalledWith('caf', { bookNames: ['People', 'Places'], limit: 100 });
        expect(lore.readEntries).toHaveBeenLastCalledWith(['LOC:2']);
        expect(searchLorebookVisibleBodies(lore, visible, 'café')).toHaveLength(1);
        expect(searchLorebookVisibleBodies(lore, visible, 'crossing')).toHaveLength(1);
    });
});

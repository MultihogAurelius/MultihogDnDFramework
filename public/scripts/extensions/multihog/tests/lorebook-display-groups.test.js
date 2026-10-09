import { describe, expect, it } from 'vitest';
import { groupLorebookManifest, stockLorebookCategory } from '../src/ui/panel/lorebook-display-groups.js';

describe('Lorebook Agent display groups', () => {
    it('hides tagged seeds but retains ordinary records in misleadingly named books', () => {
        const ordinary = { id: 'NPC:1', book: 'Ordinary_Skeleton' };
        const groups = groupLorebookManifest([ordinary, { id: 'LOC:2', book: 'Renamed', isSkeleton: true }]);
        expect(groups).toHaveLength(1);
        expect(groups[0].items).toEqual([ordinary]);
    });
    it.each([
        ['Game_Master_2026_09_03_04h13m43s820ms_NPCs', 'NPCs'],
        ['Game_Master_2026_09_03_04h13m43s820ms_Locations', 'Locations'],
        ['anything_Quests', 'Quests'], ['anything_Factions', 'Factions'],
        ['anything_Events', 'Events'], ['anything_World', 'World'],
    ])('maps %s to %s without knowing its prefix', (book, category) => {
        expect(stockLorebookCategory(book)).toBe(category);
    });

    it('absorbs prefixed and unprefixed stock books while preserving real book identity on rows', () => {
        const rows = [
            { id: 'LOC:1', book: 'Game_Master_2026_Locations' },
            { id: 'LOC:2', book: 'Locations' },
            { id: 'EVENT:3', book: 'Game_Master_2026_Events' },
            { id: 'WI:4', book: 'Custom_Archive' },
        ];
        const groups = groupLorebookManifest(rows);
        expect(groups.map(group => group.displayName)).toEqual(['Locations', 'Events', 'Custom_Archive']);
        expect(groups[0].items).toEqual(rows.slice(0, 2));
        expect(groups[0].bookName).toBe('Game_Master_2026_Locations');
        expect(groups[0].items.map(item => item.book)).toEqual(['Game_Master_2026_Locations', 'Locations']);
    });

    it('creates empty action headers using the active creation prefix', () => {
        const groups = groupLorebookManifest([], {
            prefix: 'Game_Master_2026', ensureNpcs: true, ensureLocations: true,
        });
        expect(groups).toEqual([
            expect.objectContaining({ bookName: 'Game_Master_2026_NPCs', displayName: 'NPCs', items: [] }),
            expect.objectContaining({ bookName: 'Game_Master_2026_Locations', displayName: 'Locations', items: [] }),
        ]);
    });

    it('does not misclassify custom names that merely contain a category word', () => {
        expect(stockLorebookCategory('Events_Archive')).toBeNull();
        expect(stockLorebookCategory('MyLocationsNotes')).toBeNull();
    });
});

import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreSelection: vi.fn() }));
vi.mock('../portraits.js', () => ({ normalizeLocationPath: value => String(value || '').split(/\s*::\s*/).map(part => part.trim()).filter(Boolean).join(' :: ') }));
import { readSceneLocation, readSceneLocationByPath } from '../../../multihog/scene-lore.js';
import { resolveDungeonMapForLocation } from '../dungeon-reality.js';

function fixture(extra = []) {
    const catalog = [
        { id: 'LOC:1', category: 'LOC', label: 'City', book: 'Renamed mixed book' },
        { id: 'LOC:2', category: 'LOC', label: 'City :: Ward', book: 'Another book' },
        { id: 'LOC:3', category: 'LOC', label: 'Elsewhere', book: 'City_Locations' },
        { id: 'NPC:4', category: 'NPC', label: 'City :: Ward', book: 'Another book' },
        { id: 'LOC:5', category: 'LOC', label: 'City :: Seed', isSkeleton: true },
        ...extra,
    ];
    const state = { activeRouterKeys: ['LOC:2'], pinnedRouterKeys: [] };
    const readSelection = vi.fn(async select => {
        const ids = select(catalog, state);
        return { catalog, state, rows: ids.map(id => {
            const item = catalog.find(row => row.id === id);
            return { ...item, entry: { comment: item.label, content: `Body ${id}`, key: [], extensions: { multihogStableId: id } } };
        }) };
    });
    return { readSelection, catalog, state };
}

describe('scoped Scene View location reads', () => {
    it('uses entry category across renamed and mixed books, fetching only the location and map ancestors', async () => {
        const f = fixture();
        const scene = await readSceneLocation('City :: Ward', f);
        expect(scene).toMatchObject({ resolvedPath: 'City :: Ward', locationId: 'LOC:2', locationContent: 'Body LOC:2' });
        expect(Object.keys(scene.entries)).toEqual(['LOC:1', 'LOC:2']);
        expect(f.readSelection).toHaveBeenCalledTimes(1);
    });

    it('retains footer leaf matching and database activation hints', async () => {
        const f = fixture([{ id: 'LOC:6', category: 'LOC', label: 'Other City :: Ward' }]);
        expect((await readSceneLocation('Ward', f)).locationId).toBe('LOC:2');
    });

    it('unknown and empty footer locations do not select unrelated bodies', async () => {
        for (const text of ['', 'Unknown Harbor']) {
            const scene = await readSceneLocation(text, fixture());
            expect(scene).toMatchObject({ resolvedPath: null, locationId: '', locationContent: '', entries: {} });
        }
    });

    it('rejects duplicate location and ancestor breadcrumbs instead of choosing a book', async () => {
        for (const label of ['City', 'City :: Ward']) {
            const f = fixture([{ id: 'LOC:7', category: 'LOC', label, book: 'Duplicate label' }]);
            await expect(readSceneLocation('City :: Ward', f)).rejects.toMatchObject({ code: 'AMBIGUOUS_LOCATION' });
        }
        await expect(readSceneLocationByPath('City :: Ward', fixture([{ id: 'LOC:7', category: 'LOC', label: 'City :: Ward' }])))
            .rejects.toMatchObject({ code: 'AMBIGUOUS_LOCATION' });
    });

    it('detail selection reads exactly one scoped entry and counts pins as active', async () => {
        const f = fixture(); f.state.activeRouterKeys = []; f.state.pinnedRouterKeys = ['LOC:2'];
        expect(await readSceneLocationByPath('City::Ward', f)).toMatchObject({ id: 'LOC:2', book: 'Another book', is_active: true });
        expect(await readSceneLocationByPath('Missing', f)).toBeNull();
    });

    it('map resolution keeps the compact ancestor ID across multiple books', async () => {
        const f = fixture(); const original = f.readSelection.getMockImplementation();
        f.readSelection.mockImplementation(async select => {
            const result = await original(select);
            result.rows[0].entry.content = '[MAP]\nSITE: City\nKIND: SETTLEMENT\nAREAS:\nA1 | Ward | description\n[/MAP]';
            return result;
        });
        const scene = await readSceneLocation('City :: Ward', f);
        const map = resolveDungeonMapForLocation(scene.entries, scene.resolvedPath);
        expect(map?.entryId).toBe('LOC:1');
    });
});

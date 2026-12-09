import { readCampaignLoreSelection } from './lore-catalog.js';
import { normalizeLocationPath } from './location-path.js';
import { resolveCurrentLocationPath } from '../extensions/multihog/location-resolver.js';
import { locationContainsSiteRoot, stripDungeonMapSection } from '../extensions/multihog/dungeon-reality.js';

/** Resolve breadcrumb presentation from metadata, then read only the location and possible map ancestors. */
export async function readSceneLocation(rawText, { readSelection = readCampaignLoreSelection } = {}) {
    let resolvedPath = null;
    let locationId = '';
    const result = await readSelection((catalog, state) => {
        const locations = catalog.filter(row => row.category === 'LOC' && !row.isSkeleton);
        const active = new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...(state.pinnedRouterKeys || [])]);
        resolvedPath = resolveCurrentLocationPath(rawText, locations.map(row => row.path || row.label), {
            activeLocPaths: locations.filter(row => active.has(row.id)).map(row => row.path || row.label),
        });
        const matches = locations.filter(row => normalizeLocationPath(row.path || row.label) === resolvedPath);
        if (matches.length > 1) throw Object.assign(new Error('More than one scoped location has this breadcrumb.'), { code: 'AMBIGUOUS_LOCATION' });
        locationId = matches[0]?.id || '';
        const byId = new Map(locations.map(row => [row.id, row]));
        const ancestorIds = new Set();
        let cursor = byId.get(locationId);
        while (cursor) {
            ancestorIds.add(cursor.id);
            cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
        }
        const selected = locations.filter(row => ancestorIds.has(row.id)
            || locationContainsSiteRoot(resolvedPath || rawText, row.path || row.label));
        const paths = new Set();
        for (const row of selected) {
            const path = normalizeLocationPath(row.path || row.label);
            if (paths.has(path)) throw Object.assign(new Error('More than one scoped map ancestor has this breadcrumb.'), { code: 'AMBIGUOUS_LOCATION' });
            paths.add(path);
        }
        return selected.map(row => row.id);
    });
    const row = result.rows.find(item => item.id === locationId);
    const visibleContent = [row?.renderedCore || '', stripDungeonMapSection(row?.entry.content || '')].filter(Boolean).join('\n\n');
    return { resolvedPath, locationId, locationContent: visibleContent,
        entries: Object.fromEntries(result.rows.map(item => [item.id, item.entry])) };
}

/** A path is a display selector only; duplicates must be explicitly disambiguated by ID. */
export async function readSceneLocationByPath(path, { readSelection = readCampaignLoreSelection } = {}) {
    const normalized = normalizeLocationPath(path);
    if (!normalized) return null;
    const result = await readSelection(catalog => {
        const matches = catalog.filter(row => row.category === 'LOC' && !row.isSkeleton
            && normalizeLocationPath(row.path || row.label) === normalized);
        if (matches.length > 1) throw Object.assign(new Error('More than one scoped location has this breadcrumb.'), { code: 'AMBIGUOUS_LOCATION' });
        return matches.map(row => row.id);
    });
    const row = result.rows[0];
    if (!row) return null;
    const state = result.state;
    return { id: row.id, book: row.book, label: row.entry.comment, keys: row.entry.key || [],
        fields: row.fields || [], renderedCore: row.renderedCore || '',
        content: [row.renderedCore || '', stripDungeonMapSection(row.entry.content || '')].filter(Boolean).join('\n\n'),
        is_active: [...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...(state.pinnedRouterKeys || [])].includes(row.id) };
}

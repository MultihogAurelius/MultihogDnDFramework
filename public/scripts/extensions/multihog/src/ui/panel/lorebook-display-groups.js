import { isSkeletonEntry } from '../../state/lore-entry-role.js';

const STOCK_CATEGORIES = new Map([
    ['npc', 'NPCs'], ['npcs', 'NPCs'],
    ['loc', 'Locations'], ['location', 'Locations'], ['locations', 'Locations'],
    ['quest', 'Quests'], ['quests', 'Quests'],
    ['fac', 'Factions'], ['faction', 'Factions'], ['factions', 'Factions'],
    ['event', 'Events'], ['events', 'Events'],
    ['world', 'World'],
]);

/** Derive a stock display category from the final book-name segment only. */
export function stockLorebookCategory(bookName) {
    const finalSegment = String(bookName || '').split('_').at(-1).toLowerCase();
    return STOCK_CATEGORIES.get(finalSegment) || null;
}

/** Group scoped manifest rows for display while retaining their real database book names. */
export function groupLorebookManifest(manifest, options = {}) {
    const groups = new Map();
    const prefix = String(options.prefix || '').trim();
    for (const item of manifest || []) {
        if (!item?.book || isSkeletonEntry(item)) continue;
        // Database category survives book renames and branch clone labels. Public ID prefixes
        // and book names are not a substitute for a current normalized category.
        const category = item.category ? STOCK_CATEGORIES.get(String(item.category).toLowerCase()) || null : stockLorebookCategory(item.book);
        const key = category ? `stock:${category}` : `book:${item.book}`;
        const displayName = category || (prefix && item.book.startsWith(`${prefix}_`)
            ? item.book.slice(prefix.length + 1) : item.book);
        if (!groups.has(key)) groups.set(key, {
            key,
            bookName: item.book,
            displayName,
            items: [],
        });
        groups.get(key).items.push(item);
    }

    const ensure = category => {
        const key = `stock:${category}`;
        if (!groups.has(key)) groups.set(key, {
            key,
            bookName: prefix ? `${prefix}_${category}` : category,
            displayName: category,
            items: [],
        });
    };
    if (options.ensureNpcs) ensure('NPCs');
    if (options.ensureLocations) ensure('Locations');
    return [...groups.values()];
}

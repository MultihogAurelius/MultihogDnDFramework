export const LOREBOOK_STABLE_ID_EXTENSION = 'multihogStableId';

const COMPACT_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/;

export function isCompactLorebookId(value) {
    return COMPACT_ID_PATTERN.test(String(value || ''));
}

export function getEntryCompactId(entry) {
    const value = entry?.extensions?.[LOREBOOK_STABLE_ID_EXTENSION];
    return isCompactLorebookId(value) ? value : '';
}

export function getEntryReference(bookName, uid, entry) {
    return getEntryCompactId(entry) || `${bookName}::${uid}`;
}

/**
 * Build the single compatibility boundary between immutable compact IDs and
 * SillyTavern's book-local entry keys. New persisted state must use `publicId`;
 * `legacyId` exists only while whole-book compatibility APIs still require it.
 */
export function buildLorebookEntryIndex(allBooks) {
    const byId = new Map();
    const byLabel = new Map();
    for (const [bookName, book] of Object.entries(allBooks || {})) {
        for (const [uid, entry] of Object.entries(book?.entries || {})) {
            const legacyId = `${bookName}::${uid}`;
            const publicId = getEntryReference(bookName, uid, entry);
            const row = { publicId, legacyId, bookName, uid: String(uid), entry };
            byId.set(publicId.toLowerCase(), row);
            byId.set(legacyId.toLowerCase(), row);
            const label = String(entry?.comment || entry?.key?.[0] || '').replace(/^\[.*?\]\s*/i, '').trim().toLowerCase();
            if (label && !byLabel.has(label)) byLabel.set(label, row);
        }
    }
    return { byId, byLabel };
}

export function resolveLorebookEntry(reference, allBooksOrIndex, { allowLabel = true } = {}) {
    const value = String(reference || '').trim();
    if (!value) return null;
    const index = allBooksOrIndex?.byId instanceof Map
        ? allBooksOrIndex
        : buildLorebookEntryIndex(allBooksOrIndex);
    return index.byId.get(value.toLowerCase())
        || (allowLabel ? index.byLabel.get(value.replace(/^\[.*?\]\s*/i, '').toLowerCase()) : null)
        || null;
}

export function compactLorebookId(reference, allBooksOrIndex) {
    return resolveLorebookEntry(reference, allBooksOrIndex, { allowLabel: false })?.publicId || String(reference || '');
}

export function legacyLorebookId(reference, allBooksOrIndex) {
    return resolveLorebookEntry(reference, allBooksOrIndex)?.legacyId || '';
}

export function isEntryInBookSuffix(row, suffix) {
    const bookName = String(row?.bookName || '').toLowerCase();
    const normalizedSuffix = String(suffix || '').toLowerCase();
    return bookName === normalizedSuffix || bookName.endsWith(`_${normalizedSuffix}`);
}

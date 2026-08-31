/** Returns true when a lorebook belongs to one campaign prefix. */
export function bookBelongsToCampaignPrefix(bookName, prefix) {
    if (!prefix) return false;
    const lowerBook = String(bookName).toLowerCase();
    const lowerPrefix = String(prefix).toLowerCase();
    if (lowerBook === lowerPrefix) return true;
    const rest = lowerBook.startsWith(`${lowerPrefix}_`)
        ? lowerBook.slice(lowerPrefix.length + 1)
        : null;
    return rest !== null && !rest.includes('_');
}

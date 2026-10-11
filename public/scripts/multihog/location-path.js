/** Breadcrumb presentation only; immutable lore IDs remain the ownership authority. */
export function normalizeLocationPath(path) {
    if (!path) return '';
    return path.split('::').map(part => part.trim()).filter(Boolean).join(' :: ');
}

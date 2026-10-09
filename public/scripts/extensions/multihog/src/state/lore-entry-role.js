/** Entry roles survive book rename, movement and mixed-category books. */
export function isSkeletonEntry(value) {
    return value?.isSkeleton === true || value?.extensions?.rpgSkeleton === true;
}

export function isWorldReportEntry(value) {
    const metadata = value?.extensions?.rpgWorldProgression;
    return !isSkeletonEntry(value) && (value?.isWorldReport === true
        || Boolean(metadata && typeof metadata === 'object' && !Array.isArray(metadata)));
}

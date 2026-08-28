function clone(value) {
    return JSON.parse(JSON.stringify(value ?? null));
}

export function isEmptyMap(value) {
    return !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0;
}

export const IMAGE_MAP_KEYS = ['customPortraits', 'customLocationImages'];
const IMAGE_MAP_KEY_SET = new Set(IMAGE_MAP_KEYS);

const ALLOW_EMPTY_IMAGE_MAP_REASONS = new Set(['purge-portraits', 'factory-reset']);

/**
 * Empty maps may replace stored links only after an explicit portrait mutation
 * (delete/purge) or an explicit checkpoint reason. Boot/save races never count.
 */
export function shouldPreserveStoredImageMaps({
    allowEmpty = false,
    checkpointReason = '',
    mutationEpoch = 0,
    persistedEpoch = 0,
} = {}) {
    if (allowEmpty || ALLOW_EMPTY_IMAGE_MAP_REASONS.has(String(checkpointReason || ''))) return false;
    return Number(mutationEpoch) <= Number(persistedEpoch);
}

/**
 * Copy stored portrait/location maps onto `target` when the target maps are empty.
 * @returns {boolean} true if any map was restored
 */
export function preserveStoredImageMaps(target, stored) {
    if (!target || typeof target !== 'object') return false;
    const source = stored && typeof stored === 'object' ? stored : {};
    let restored = false;
    for (const key of IMAGE_MAP_KEYS) {
        if (isEmptyMap(target[key]) && !isEmptyMap(source[key])) {
            target[key] = clone(source[key]);
            restored = true;
        }
    }
    return restored;
}

/**
 * Copy live campaign projection fields onto the campaign document.
 * Empty portrait/location maps never replace a non-empty stored map.
 */
export function mergeLiveProjectionIntoCampaign(live, campaign, campaignKeys) {
    const next = clone(campaign && typeof campaign === 'object' ? campaign : {});
    if (!live || typeof live !== 'object') return next;
    for (const key of campaignKeys) {
        if (!Object.hasOwn(live, key)) continue;
        const value = clone(live[key]);
        if (IMAGE_MAP_KEY_SET.has(key) && isEmptyMap(value) && !isEmptyMap(next[key])) continue;
        next[key] = value;
    }
    return next;
}

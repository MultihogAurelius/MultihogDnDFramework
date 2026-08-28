function clonePortraitMap(map) {
    return map && typeof map === 'object'
        ? JSON.parse(JSON.stringify(map))
        : {};
}

const portraitMutationEpochByChat = new Map();

/** Record that the user (or an explicit tool) changed portrait/location maps for a chat. */
export function notePortraitMapsMutated(chatId) {
    const id = String(chatId || '');
    if (!id) return;
    portraitMutationEpochByChat.set(id, (portraitMutationEpochByChat.get(id) || 0) + 1);
}

export function getPortraitMapMutationEpoch(chatId) {
    return portraitMutationEpochByChat.get(String(chatId || '')) || 0;
}

/** Mark every known chat partition as intentionally cleared (purge / factory reset). */
export function noteAllPortraitMapsMutated(settings) {
    const ids = new Set(Object.keys(settings?.chatStates || {}));
    const owner = String(settings?.chatStateProjectionOwner || '');
    if (owner) ids.add(owner);
    for (const id of ids) notePortraitMapsMutated(id);
    if (!ids.size) notePortraitMapsMutated('_all');
}

/**
 * Snapshot the live portrait and location-image maps into one chat partition.
 * Portrait ownership is always per-chat, independently of the broader Chat Link toggle.
 */
export function snapshotPortraitMapsForChat(settings, chatId) {
    if (!settings || !chatId) return false;
    if (!settings.chatStates || typeof settings.chatStates !== 'object') settings.chatStates = {};
    const partition = settings.chatStates[chatId] || {};
    partition.customPortraits = clonePortraitMap(settings.customPortraits);
    partition.customLocationImages = clonePortraitMap(settings.customLocationImages);
    settings.chatStates[chatId] = partition;
    return true;
}

/** Replace the live image maps with the selected chat's maps. An unseen chat starts empty. */
export function loadPortraitMapsForChat(settings, chatId) {
    if (!settings || !chatId) return false;
    const partition = settings.chatStates?.[chatId];
    settings.customPortraits = clonePortraitMap(partition?.customPortraits);
    settings.customLocationImages = clonePortraitMap(partition?.customLocationImages);
    return !!partition;
}

/** Preserve legacy top-level maps under the active chat once before strict partition loading. */
export function migrateLegacyPortraitMapsToChat(settings, chatId) {
    if (!settings || !chatId || Number(settings.portraitChatScopeVersion) >= 1) return false;
    if (!settings.chatStates || typeof settings.chatStates !== 'object') settings.chatStates = {};
    const partition = settings.chatStates[chatId] || {};
    if (!Object.prototype.hasOwnProperty.call(partition, 'customPortraits')) {
        partition.customPortraits = clonePortraitMap(settings.customPortraits);
    }
    if (!Object.prototype.hasOwnProperty.call(partition, 'customLocationImages')) {
        partition.customLocationImages = clonePortraitMap(settings.customLocationImages);
    }
    settings.chatStates[chatId] = partition;
    settings.portraitChatScopeVersion = 1;
    return true;
}

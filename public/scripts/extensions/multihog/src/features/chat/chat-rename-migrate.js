import { getSettings, sanitizeCampaignPrefixString } from '../../../state-manager.js';
import { runtimeState } from '../../app/runtime-state.js';

/** Keep an existing lorebook prefix pinned when a transcript filename changes. */
export function preserveCampaignPrefixAfterRename(settings, oldId, newId) {
    if (!settings || !oldId || !newId) return false;
    const current = String(settings.routerCampaignPrefix || '').trim()
        || sanitizeCampaignPrefixString(oldId);
    const derivedNew = sanitizeCampaignPrefixString(newId);
    const linked = (Array.isArray(settings.campaignBooks) && settings.campaignBooks.length > 0)
        || (Array.isArray(settings.activeRouterKeys) && settings.activeRouterKeys.length > 0)
        || (Array.isArray(settings.activeWorldKeys) && settings.activeWorldKeys.length > 0);
    if (!current || current === derivedNew || !linked) return false;

    const anchor = String(settings.routerCampaignPrefixOverrideAnchorChatId || '').trim();
    if (anchor && anchor !== oldId && anchor !== newId) return false;
    settings.routerCampaignPrefix = current;
    settings.routerCampaignPrefixOverride = current;
    settings.routerCampaignPrefixOverrideAnchorChatId = newId;
    return true;
}

export function stripChatFileExtension(name) {
    return String(name || '').replace(/\.jsonl$/i, '');
}

/** Retained only for callers compiled against the old rename helper. */
export function partitionLooksEmpty(value) {
    return !value || (typeof value === 'object' && Object.keys(value).length === 0);
}

/** A SQLite chat rename changes only its display name; campaign identity is immutable. */
export async function onChatRenamedMigrate(detail, { saveSettings } = {}) {
    const stableId = String(detail?.chatId || SillyTavern.getContext().getCurrentChatId?.() || '');
    if (!stableId) return false;
    const settings = getSettings();
    runtimeState.currentChatId = stableId;
    if (typeof saveSettings === 'function') await Promise.resolve(saveSettings(true));
    return true;
}

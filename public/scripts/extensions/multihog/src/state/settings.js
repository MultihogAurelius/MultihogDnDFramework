/**
 * Live access to the first-party Multihog state.
 *
 * This temporary read facade is side-effect free. Defaults and validation are
 * applied explicitly when SQLite publishes a new view, not on every UI read.
 */

import { bindGetSettings } from './settings-ref.js';
import { getRuntimeSettings } from './sqlite-state-store.js';

export function getSettings() {
    return getRuntimeSettings();
}

/** Human-readable book-name helper. This is not a campaign identity. */
export function sanitizeCampaignPrefixString(raw) {
    if (!raw) return '';
    return String(raw).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function getEffectiveRouterCampaignPrefix(chatId) {
    const settings = getSettings();
    const id = String(chatId || '');
    const override = sanitizeCampaignPrefixString(settings.routerCampaignPrefixOverride || '');
    const anchor = String(settings.routerCampaignPrefixOverrideAnchorChatId || '').trim();
    return override && anchor === id ? override : sanitizeCampaignPrefixString(id);
}

bindGetSettings(getSettings);

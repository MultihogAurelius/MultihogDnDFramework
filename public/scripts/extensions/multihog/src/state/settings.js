/**
 * Live access to the first-party Multihog state.
 *
 * This temporary read facade is side-effect free. Defaults and validation are
 * applied explicitly when SQLite publishes a new view, not on every UI read.
 */

import { bindGetSettings } from './settings-ref.js';
import { getRuntimeSettings } from './sqlite-state-store.js';
import { resolveBarBackground } from '../features/bar-colors.js';

export function getSettings() {
    return getRuntimeSettings();
}

export function getBarBackground(barId, defaultBackground, pct = null) {
    if (!barId) return defaultBackground;
    const cfg = getSettings().barColors?.[barId];
    return resolveBarBackground(cfg, defaultBackground, pct, barId);
}

export function getBarShowAsPercentage(barId) {
    const cfg = barId ? getSettings().barColors?.[barId] : null;
    return Boolean(cfg && typeof cfg === 'object' && cfg.showAsPercentage);
}

export function getBarAnimateChanges(barId) {
    const cfg = barId ? getSettings().barColors?.[barId] : null;
    return Boolean(cfg && typeof cfg === 'object' && cfg.animateChanges);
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

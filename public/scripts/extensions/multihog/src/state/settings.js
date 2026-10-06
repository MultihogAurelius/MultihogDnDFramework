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

export function getBarBackground(barId, defaultBackground, pct = null) {
    if (!barId) return defaultBackground;
    const cfg = getSettings().barColors?.[barId];
    if (!cfg) {
        const isHP = barId.endsWith(':HP') || barId.includes(':HPBAR');
        if (isHP && pct !== null && (defaultBackground === '#00ffaa' || defaultBackground == null)) {
            return pct > 60 ? '#00ffaa' : pct > 30 ? '#ffaa00' : '#ff5555';
        }
        return defaultBackground;
    }
    if (typeof cfg === 'string') return cfg;
    if (cfg.mode === 'gradient') return `linear-gradient(90deg, ${cfg.color}, ${cfg.color2 || cfg.color})`;
    if (cfg.mode === 'dynamic') {
        const value = pct === null ? 100 : pct;
        return value > 60 ? '#00ffaa' : value > 30 ? '#ffaa00' : '#ff5555';
    }
    return cfg.color;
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

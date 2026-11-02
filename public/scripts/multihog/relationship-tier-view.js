import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { getFriendshipTier, getAffectionTier, getRelTierBadgeStyle, getRelTierDetailedStyle, getRelTierDetailedLabelStyle } from '../extensions/multihog/src/state/relationship-math.js';

export function renderRelTierBadge(type, value, max) {
    const tier = type === 'friendship' ? getFriendshipTier(value, max) : getAffectionTier(value, max);
    return `<span class="rt-npc-tier-badge ${type}" style="${getRelTierBadgeStyle(type, value, max)}" title="${escapeHtml(tier.hint)}">${escapeHtml(tier.label)}</span>`;
}

export function renderRelTierRow(friendshipVal, affectionVal, max) {
    return `<div class="rt-npc-tier-row">${renderRelTierBadge('friendship', friendshipVal, max)}${renderRelTierBadge('affection', affectionVal, max)}</div>`;
}

export function renderRelTierDetailed(type, value, max) {
    const tier = type === 'friendship' ? getFriendshipTier(value, max) : getAffectionTier(value, max);
    const axisLabel = type === 'friendship' ? 'Friendship' : 'Affection';
    return `<div class="rt-npc-tier-detailed ${type}" style="${getRelTierDetailedStyle(type, value, max)}">
        <span class="rt-npc-tier-detailed-label" style="${getRelTierDetailedLabelStyle(type, value, max)}">${axisLabel} tier: ${escapeHtml(tier.label)}</span>
        <span class="rt-npc-tier-detailed-hint">— ${escapeHtml(tier.hint)}</span>
    </div>`;
}

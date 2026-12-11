import { NARRATIVE_PACING_MODES } from './narrator-defaults.js';

export const PANEL_CONFIGURATION_CONTROLS = Object.freeze([
    ['rt-cleanup-threshold-inp', 'routerCleanupTokenThreshold', 'number', 50, 5000, 300],
    ['rt-cleanup-every-inp', 'routerCleanupEvery', 'number', 0, 100, 0],
    ['rt-cleanup-use-threshold-chk', 'routerCleanupUseThreshold', 'checkbox'],
    ['rt-prompt-context-val', 'directPromptContext', 'number', 0, Number.MAX_SAFE_INTEGER, 5],
]);

/** Native preferences use the same owning queues as the agent settings. */
export const GENERAL_CONFIGURATION_CONTROLS = [
    ['rpg_tracker_debug', 'debugMode', 'checkbox'],
    ['rpg_tracker_debug_reply_saved', 'showReplySavedBanner', 'checkbox'],
    ['rpg_tracker_animate_hp_bars', 'animateHpBarChanges', 'checkbox'],
    ['rpg_tracker_animate_all_custom_bars', 'animateAllCustomBarChanges', 'checkbox'],
    ['rpg_tracker_ctx_worldinfo', 'ctxWorldInfo', 'checkbox'],
    ['rpg_tracker_chat_link_enabled', 'chatLinkEnabled', 'checkbox'],
    ['rpg_tracker_daynight_cycle', 'dayNightCycleEnabled', 'checkbox'],
    ['rpg_tracker_xp_bar_bottom', 'xpBarAtBottom', 'checkbox'],
    ['rpg_tracker_auto_reset_prompts', 'autoResetPromptsOnUpdate', 'checkbox'],
    ['rpg_tracker_show_total_value', 'showTotalInventoryValue', 'checkbox'],
    ['rpg_tracker_inventory_worth_mode', 'inventoryWorthMode', 'choice', ['hover', 'display']],
    ['rpg_tracker_custom_sysprompt', 'customSysprompt', 'checkbox'],
    ['rpg_tracker_font_size', 'fontSize', 'number', 8, 32, 13],
    ['rpg_agent_font_size', 'agentFontSize', 'number', 8, 32, 13],
    ...PANEL_CONFIGURATION_CONTROLS,
    ...['stack', 'tabs'].map(value => [`#rpg_tracker_layout_mode_seg button[data-value="${value}"]`, 'panelLayoutMode', 'choice-button', value]),
    ...NARRATIVE_PACING_MODES.map(value =>
        [`input[name="rpg_narrative_pacing"][value="${value}"]`, 'narrativePacing', 'choice-radio', value]),
];

/** Presentation reads committed values; pending inputs are owned by the editor. */
export function renderGeneralConfiguration(root, values) {
    for (const [id, key] of [['rpg_tracker_font_size_val', 'fontSize'], ['rpg_agent_font_size_val', 'agentFontSize']]) {
        const node = root?.querySelector?.(`#${id}`); if (node) node.textContent = `${values[key] ?? 13}px`;
    }
    for (const [selector, key] of [['#rpg-tracker-panel', 'fontSize'], ['#rt_cfe_preview', 'fontSize'], ['#rpg-tracker-agent', 'agentFontSize']]) {
        const nodes = root?.querySelectorAll ? root.querySelectorAll(selector) : [root?.querySelector?.(selector)].filter(Boolean);
        for (const node of nodes) node.style.setProperty('--rt-base-size', `${values[key] ?? 13}px`);
    }
    const narrator = root?.querySelector?.('#rpg_narrator_config_block');
    if (narrator) narrator.style.display = values.customSysprompt ? 'none' : '';
    renderNarrativePacing(root, values.narrativePacing);
    const threshold = root?.querySelector?.('#rt-cleanup-threshold-row');
    if (threshold) {
        threshold.style.opacity = values.routerCleanupUseThreshold ? '1' : '0.35';
        threshold.style.pointerEvents = values.routerCleanupUseThreshold ? 'auto' : 'none';
    }
}

/** The server applies the same bounds as the panel, including non-UI callers. */
export function invalidPanelConfiguration(value, changed) {
    for (const [, key, kind, min, max] of PANEL_CONFIGURATION_CONTROLS) {
        if (!changed.includes(key) || value[key] === undefined) continue;
        if (kind === 'checkbox' ? typeof value[key] !== 'boolean'
            : !Number.isSafeInteger(value[key]) || value[key] < min || value[key] > max) return `Invalid ${key} panel preference.`;
    }
    return null;
}

export function renderNarrativePacing(root, mode) {
    for (const node of root?.querySelectorAll?.('input[name="rt_onboarding_narrative_pacing"]') || []) node.checked = node.value === mode;
}

export function validFullViewSections(value) {
    return Array.isArray(value) && value.length <= 128 && new Set(value).size === value.length
        && value.every(tag => typeof tag === 'string' && !!tag.trim() && tag.length <= 80 && !['__proto__', 'constructor', 'prototype'].includes(tag));
}
export function invalidFullViewPreference(value, changed) {
    return changed.includes('fullViewSections') && value.fullViewSections !== undefined && !validFullViewSections(value.fullViewSections)
        ? 'Full-view sections must contain at most 128 unique bounded tags.' : null;
}

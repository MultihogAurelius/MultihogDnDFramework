export const AGENT_POSITION_ROLES = Object.freeze({
    worldProgressionInjectionPosition: 'worldProgressionInjectionRole',
    loreInjectionPosition: 'loreInjectionRole', routerDefaultPosition: 'routerDefaultRole',
});
export const AGENT_LOOKBACK_FIELDS = ['routerLookbackSinceLastRun', 'routerLookbackSinceLastUser'];
export const AGENT_POLICY_CONTROLS = [
    ['rpg_tracker_router_retire_basic', 'routerBasicMode', 'force-off'],
    ['rt-agent-retire-basic', 'routerBasicMode', 'force-off'],
    ['rpg-tracker-pause-btn', 'paused', 'toggle'],
    ['rpg_tracker_lookback_since_last_user', 'lookbackSinceLastUser', 'checkbox'],
    ['rpg_tracker_lookback_messages', 'lookbackMessages', 'number', 1, Number.MAX_SAFE_INTEGER, 2],
    ['rpg_tracker_history_count', 'trackerHistoryCount', 'number', 1, Number.MAX_SAFE_INTEGER, 1],
    ['rpg_tracker_full_audit_max_tokens', 'fullAuditMaxTokens', 'number', 4000, 1000000, 32000],
    ['rpg_tracker_state_run_every', 'stateTrackerRunEvery', 'number', 1, Number.MAX_SAFE_INTEGER, 1],
    ['rpg_tracker_state_swipe_rollback', 'stateTrackerSwipeRollback', 'checkbox'],
    ['rpg_tracker_router_enabled', 'routerEnabled', 'checkbox'],
    ['rpg_tracker_router_native_keyword_activation', 'routerNativeKeywordActivation', 'checkbox'],
    ['rt-agent-router-native-kw', 'routerNativeKeywordActivation', 'checkbox'],
    ['rpg_tracker_router_include_hidden', 'routerIncludeHidden', 'checkbox'],
    ['rt-agent-router-include-hidden', 'routerIncludeHidden', 'checkbox'],
    ['rpg_tracker_router_swipe_rollback', 'routerSwipeRollback', 'checkbox'],
    ['rt-agent-router-swipe-rollback', 'routerSwipeRollback', 'checkbox'],
    ['rt-agent-router-pause-btn', 'routerPaused', 'toggle'],
    ...[['rpg_tracker_router_lookback_since_last_run', 'since_last_run'], ['rpg_tracker_router_lookback_since_last_user', 'since_last_user'],
        ['rpg_tracker_router_lookback_fixed', 'fixed'], ['rt-agent-lookback-mode-run', 'since_last_run'],
        ['rt-agent-lookback-mode-user', 'since_last_user'], ['rt-agent-lookback-mode-fixed', 'fixed']]
        .map(([id, mode]) => [id, 'routerLookbackSinceLastRun', 'lookback-mode', mode]),
    ...[['rpg_tracker_router_lookback', 'rt-agent-router-lookback', 'routerLookback', 1, 100, 4],
        ['rpg_tracker_router_run_every', 'rt-agent-router-run-every', 'routerRunEvery', 1, 50, 3],
        ['rpg_tracker_router_max_turns', 'rt-agent-router-max-turns', 'routerMaxTurns', 1, 50, 5],
        ['rpg_tracker_router_max_activations', 'rt-agent-router-max-activations', 'routerMaxActivations', 1, 20, 12],
        ['rpg_tracker_router_max_keyword_overflow', 'rt-agent-router-kw-overflow-cap', 'routerMaxKeywordOverflow', 0, 50, 6]]
        .flatMap(([native, panel, key, min, max, fallback]) => [native, panel].map(id => [id, key, 'number', min, max, fallback])),
    ['rpg_tracker_lore_injection_position', 'loreInjectionPosition', 'position-role'],
    ['rpg_tracker_lore_injection_depth', 'loreInjectionDepth', 'number', 0, 9999, 4],
    ['rpg_tracker_router_default_position', 'routerDefaultPosition', 'position-role'],
    ['rpg_tracker_router_default_depth', 'routerDefaultDepth', 'number', 0, 9999, 4],
    ['rpg_tracker_router_default_order', 'routerDefaultOrder', 'number', 0, 9999, 100],
];

/** Validate changed compound policies without rejecting unrelated old overrides. */
export function invalidAgentPolicy(value, changed) {
    for (const [position, role] of Object.entries(AGENT_POSITION_ROLES)) {
        if (![position, role].some(key => changed.includes(key))) continue;
        const p = Object.hasOwn(value, position) ? value[position] : 4, r = Object.hasOwn(value, role) ? value[role] : 0;
        if (!(position === 'routerDefaultPosition' ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 4]).includes(p)
            || ![0, 1, 2].includes(r) || (p !== 4 && r !== 0)) return 'Choose a valid injection position and role together.';
    }
    if (AGENT_LOOKBACK_FIELDS.some(key => changed.includes(key))) {
        const run = Object.hasOwn(value, 'routerLookbackSinceLastRun') ? value.routerLookbackSinceLastRun : true;
        const user = Object.hasOwn(value, 'routerLookbackSinceLastUser') ? value.routerLookbackSinceLastUser : false;
        if (typeof run !== 'boolean' || typeof user !== 'boolean' || (run && user)) return 'Choose exactly one Lore lookback mode.';
    }
    return null;
}

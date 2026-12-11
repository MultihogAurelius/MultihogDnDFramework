export const RNG_DEFAULTS = Object.freeze({ rngEnabled: true, allToolsRng: false, diceFunctionTool: false, diceD100Mode: false,
    rngToolD20: false, rngToolD100: false, rngQueueD20: true, rngQueueD100: false });
export const RNG_FIELDS = Object.freeze(Object.keys(RNG_DEFAULTS));
const RNG_MODES = ['hybrid', 'legacy', 'none', 'all-tools'];
export const RNG_CONTROLS = [
    ['rpg_tracker_legacy_dice', 'legacyDiceNaming', 'checkbox'],
    ['rpg_tracker_dice_d100_mode', 'diceD100Mode', 'rng-d100'],
    ...[['rpg_rng_tool_d20', 'rngToolD20'], ['rpg_rng_tool_d100', 'rngToolD100'],
        ['rpg_rng_queue_d20', 'rngQueueD20'], ['rpg_rng_queue_d100', 'rngQueueD100'],
        ['rpg_tracker_dice_function_tool', 'diceFunctionTool']].map(([id, key]) => [id, key, 'rng-flag']),
    ...RNG_MODES.map(mode => [`input[name="rpg_sysprompt_rng_mode"][value="${mode}"]`, mode === 'all-tools' ? 'allToolsRng' : 'rngEnabled', 'rng-mode', mode]),
];
export const rngMode = state => state.allToolsRng ? 'all-tools' : !state.rngEnabled ? 'none' : state.diceFunctionTool ? 'hybrid' : 'legacy';

/** Derive only the RNG preferences. Mixed manually selected dice remain supported. */
export function rngConfigurationChange(state, intent) {
    const result = Object.fromEntries(RNG_FIELDS.map(key => [key, Object.hasOwn(state, key) ? state[key] : RNG_DEFAULTS[key]]));
    if (Object.values(result).some(value => typeof value !== 'boolean')) throw new TypeError('Committed RNG preferences are invalid.');
    if (intent?.type === 'mode' && RNG_MODES.includes(intent.value)) {
        result.allToolsRng = intent.value === 'all-tools';
        if (result.allToolsRng) return result;
        result.rngEnabled = intent.value !== 'none'; result.diceFunctionTool = intent.value === 'hybrid';
    } else if (intent?.type === 'd100' && typeof intent.enabled === 'boolean') {
        result.diceD100Mode = intent.enabled;
    } else if (intent?.type === 'flag' && ['rngToolD20', 'rngToolD100', 'rngQueueD20', 'rngQueueD100', 'diceFunctionTool'].includes(intent.key)
        && typeof intent.enabled === 'boolean') {
        result[intent.key] = intent.enabled;
        if (intent.key !== 'diceFunctionTool') result.diceD100Mode = Boolean(result.rngToolD100 || result.rngQueueD100);
        return result;
    } else throw new TypeError('A valid RNG mode, dice-system or flag intent is required.');
    result.rngToolD20 = result.rngEnabled && result.diceFunctionTool && !result.diceD100Mode;
    result.rngToolD100 = result.rngEnabled && result.diceFunctionTool && result.diceD100Mode;
    result.rngQueueD20 = result.rngEnabled && !result.diceD100Mode;
    result.rngQueueD100 = result.rngEnabled && result.diceD100Mode;
    return result;
}

export function invalidRngConfiguration(value, changed) {
    return [...RNG_FIELDS, 'legacyDiceNaming'].some(key => changed.includes(key)
        && typeof (Object.hasOwn(value, key) ? value[key] : key === 'legacyDiceNaming' ? false : RNG_DEFAULTS[key]) !== 'boolean')
        ? 'RNG preferences must be booleans.' : null;
}

export function renderOnboardingRng(root, values) {
    for (const node of root?.querySelectorAll?.('input[name="rt_onboarding_rng_mode"]') || []) node.checked = node.value === rngMode(values);
}

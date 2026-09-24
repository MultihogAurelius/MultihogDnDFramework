/** Apply the selected RNG mode to the campaign's tool and queue flags. */
export function selectRngToolsFromMode(settings) {
    const enabled = !!settings.rngEnabled;
    const d100 = !!settings.diceD100Mode;
    settings.rngToolD20 = enabled && settings.diceFunctionTool !== false && !d100;
    settings.rngToolD100 = enabled && settings.diceFunctionTool !== false && d100;
    settings.rngQueueD20 = enabled && !d100;
    settings.rngQueueD100 = enabled && d100;
}

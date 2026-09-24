import { describe, expect, it } from 'vitest';
import { selectRngToolsFromMode } from '../src/state/rng-mode.js';

describe('campaign RNG mode', () => {
    it.each([
        [false, true, false, [false, false, false, false]],
        [true, false, false, [false, false, true, false]],
        [true, false, true, [false, false, false, true]],
        [true, true, false, [true, false, true, false]],
        [true, true, true, [false, true, false, true]],
    ])('maps enabled=%s tool=%s d100=%s to the same tool and queue flags',
        (rngEnabled, diceFunctionTool, diceD100Mode, expected) => {
            const settings = {
                rngEnabled, diceFunctionTool, diceD100Mode,
                rngToolD20: true, rngToolD100: true, rngQueueD20: true, rngQueueD100: true,
            };
            selectRngToolsFromMode(settings);
            expect([
                settings.rngToolD20, settings.rngToolD100,
                settings.rngQueueD20, settings.rngQueueD100,
            ]).toEqual(expected);
        });
});

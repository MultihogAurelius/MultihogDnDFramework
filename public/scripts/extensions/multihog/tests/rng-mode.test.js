import { describe, expect, it } from 'vitest';
import { RNG_DEFAULTS, RNG_FIELDS, rngConfigurationChange, invalidRngConfiguration } from '../../../multihog/rng-configuration-contract.js';
import { buildDefaultSettings } from '../src/state/defaults.js';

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
            const result = rngConfigurationChange(Object.freeze(settings), { type: 'd100', enabled: diceD100Mode });
            expect([
                result.rngToolD20, result.rngToolD100,
                result.rngQueueD20, result.rngQueueD100,
            ]).toEqual(expected);
        });
});
it('RNG defaults match the factory and disabled mode retains the selected dice system for re-enable', () => {
    const factory = buildDefaultSettings();
    expect(Object.fromEntries(RNG_FIELDS.map(key => [key, factory[key]]))).toEqual(RNG_DEFAULTS);
    const off = rngConfigurationChange({ ...RNG_DEFAULTS, diceD100Mode: true }, { type: 'mode', value: 'none' });
    expect(off).toMatchObject({ rngEnabled: false, diceFunctionTool: false, diceD100Mode: true, rngToolD100: false, rngQueueD100: false });
    expect(rngConfigurationChange(off, { type: 'mode', value: 'hybrid' })).toMatchObject({ rngEnabled: true, diceFunctionTool: true, rngToolD100: true, rngQueueD100: true });
});
it('manual mixed dice and the advanced tool switch preserve existing semantics', () => {
    const mixed = rngConfigurationChange(RNG_DEFAULTS, { type: 'flag', key: 'rngToolD100', enabled: true });
    expect(mixed).toMatchObject({ diceD100Mode: true, rngQueueD20: true, rngToolD100: true, diceFunctionTool: false });
    expect(rngConfigurationChange(mixed, { type: 'flag', key: 'diceFunctionTool', enabled: true })).toEqual({ ...mixed, diceFunctionTool: true });
});
it('invalid commands and nonboolean changed policy leaves reject, while sparse deletes remain valid', () => {
    expect(() => rngConfigurationChange(RNG_DEFAULTS, { type: 'flag', key: 'currentMemo', enabled: true })).toThrow();
    expect(invalidRngConfiguration({ rngEnabled: 'false' }, ['rngEnabled'])).toBeTruthy();
    expect(invalidRngConfiguration({}, ['rngEnabled', 'legacyDiceNaming'])).toBeNull();
    expect(() => rngConfigurationChange({ rngEnabled: null }, { type: 'mode', value: 'hybrid' })).toThrow('invalid');
});

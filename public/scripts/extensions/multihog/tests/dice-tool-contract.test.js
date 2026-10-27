import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { parseDiceFormula, rollDiceFormula, secureRollDie } from '../../../multihog/dice-engine.js';
import { buildDiceToolDefinitions } from '../../../multihog/dice-tool-contract.js';

describe('bounded shared dice grammar', () => {
    it('rolls compound, signed and keep/drop formulas in order', () => {
        const rollDie = vi.fn().mockReturnValueOnce(2).mockReturnValueOnce(19).mockReturnValueOnce(3);
        expect(rollDiceFormula('2d20kh1 - d4 + 7', { rollDie })).toEqual({ total: '23', rolls: ['2', '19', '-3'], formula: '2d20kh1 - d4 + 7' });
        expect(rollDiceFormula('3d6dh1', { rollDie: () => 4 }).total).toBe('8');
        expect(rollDiceFormula('3d6dl1', { rollDie: () => 4 }).total).toBe('8');
        expect(rollDiceFormula('2d20kl1', { rollDie: () => 4 }).total).toBe('4');
    });
    it('validates all terms and comma candidates before drawing any random number', () => {
        const rollDie = vi.fn(() => 5);
        expect(rollDiceFormula('bad, 1d20+1,1d20+1', { rollDie })).toMatchObject({ total: '6', rolls: ['5'], formula: '1d20+1' });
        expect(rollDie).toHaveBeenCalledTimes(1);
        rollDie.mockClear();
        expect(rollDiceFormula('1d20 + malformed', { defaultFormula: '1d6', rollDie })).toEqual({ total: '5', rolls: ['5'], formula: '1d6', invalidFormula: '1d20 + malformed' });
        expect(rollDie).toHaveBeenCalledTimes(1);
    });
    it.each(['d0', '101d6', 'd4294967297', 'd9999999999999999999', '1d20++1', '1d20-+1', '1d20+999999999999999999', '1d20'.repeat(150), '4', 'd6+bad'])('rejects unsafe or malformed input %s', formula => {
        expect(parseDiceFormula(formula)).toBeNull();
    });
    it('bounds die size and rejects broken randomness rather than reporting a made-up value', () => {
        expect(() => secureRollDie(2 ** 32 + 1)).toThrow(RangeError);
        expect(() => rollDiceFormula('d6', { rollDie: () => 7 })).toThrow(RangeError);
        expect(Number(rollDiceFormula('d1').total)).toBe(1);
    });
});

describe('committed Narrator dice policy', () => {
    const base = { enabled: true, rngEnabled: true, diceFunctionTool: true, rngToolD20: true, rngToolD100: true };
    const names = state => buildDiceToolDefinitions({ ...base, ...state }).map(d => d.function.name);
    it('freezes both explicitly selected schemas, preserves legacy arguments and honors master power', () => {
        expect(names({})).toEqual(['RollTheDice', 'RollTheDiceD100']);
        expect(names({ enabled: false })).toEqual([]);
        expect(names({ rngToolD20: false, rngToolD100: false })).toEqual([]);
        expect(buildDiceToolDefinitions({ ...base, legacyDiceNaming: true })[0].function.parameters.required).toEqual(['who', 'formula']);
        expect(buildDiceToolDefinitions(base)[0].function.parameters.required).toContain('dc');
    });
    it('suppresses managed hybrid combat tools, restoring them after combat without browser callbacks', () => {
        expect(names({ currentMemo: '[COMBAT] round 1 [/COMBAT]' })).toEqual([]);
        expect(names({ currentMemo: '[COMBAT] END_COMBAT [/COMBAT]' })).toHaveLength(2);
        for (const state of [{ paused: true }, { customSysprompt: true }, { diceFunctionTool: false }, { rngEnabled: false },
            { customSyspromptLibrary: [{ origin: 'unlocked_base', baseTag: 'rng_system' }] }]) {
            expect(names({ currentMemo: '[COMBAT] round 1 [/COMBAT]', ...state })).toHaveLength(2);
        }
    });
    it('has no browser-owned model tool registration or dynamic combat bridge', () => {
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
        expect(index).not.toMatch(/syncDynamicRngPrompt|registerDiceFunctionTool|syncDiceFunctionToolForRngContext/);
        expect(hooks).not.toMatch(/registerFunctionTool|executeDiceToolAction|syncDiceFunctionToolForRngContext/);
        expect(hooks).toContain('export async function doDiceRoll(');
        expect(hooks).toContain('export function registerDiceSlashCommand(');
    });
});

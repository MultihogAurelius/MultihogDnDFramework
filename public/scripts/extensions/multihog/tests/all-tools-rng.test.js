import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderDiceToolResult } from '../../../../../src/multihog/dice-tools.js';
import { buildDiceToolDefinitions } from '../../../multihog/dice-tool-contract.js';
import { buildManagedMainPrompt, resolvePromptSettings } from '../../../multihog/managed-main.js';
import { composePromptContributions } from '../../../multihog/prompt-snapshot.js';
import { resolveToolDisplayName } from '../../../multihog/tool-invocation-format.js';
import { RNG_DEFAULTS, rngConfigurationChange, rngMode } from '../../../multihog/rng-configuration-contract.js';

const combat = '[COMBAT] ENEMIES: Ogre [/COMBAT]';
const roller = (...values) => vi.fn(() => values.shift());
const flat = (formula, rollDie) => JSON.parse(renderDiceToolResult(
    { who: 'Cormac', for: 'damage', formula }, { flat: true }, rollDie,
));

describe('All Tools dice results', () => {
    it('returns raw dice, group signs, flat modifier and total for compound rolls', () => {
        expect(flat('2d8-d4+5-2', roller(6, 8, 2))).toEqual({
            who: 'Cormac', for: 'damage', formula: '2d8-d4+5-2', rolls: [6, 8, 2], dropped: [],
            groups: [{ sides: 8, sign: 1, kept: [6, 8], dropped: [] }, { sides: 4, sign: -1, kept: [2], dropped: [] }],
            modifier: 3, total: 15,
        });
    });

    it.each([['kh', 20, 2], ['kl', 2, 20]])('separates kept and dropped dice with %s', (op, kept, dropped) => {
        expect(flat(`2d20${op}1+4`, roller(20, 2))).toMatchObject({
            rolls: [kept], dropped: [dropped], modifier: 4, total: kept + 4,
        });
    });

    it('uses the existing invalid-formula fallback without drawing extra dice', () => {
        const rollDie = roller(6);
        expect(flat('invalid', rollDie)).toMatchObject({ formula: '1d20', invalidFormula: 'invalid', rolls: [6], total: 6 });
        expect(rollDie).toHaveBeenCalledExactlyOnceWith(20);
    });

    it.each([
        ['2d20kl1+4', 'gte', 12, [20, 2], [2], 'FAILURE'],
        ['2d20kh1+4', 'gte', 12, [20, 2], [20], 'SUCCESS'],
        ['1d100', 'lte', 35, [35], [35], 'HIT'],
        ['1d100', 'lte', 35, [36], [36], 'MISS'],
    ])('resolves %s against the target using %s', (formula, compare, dc, draws, rolls, outcome) => {
        expect(JSON.parse(renderDiceToolResult({ who: 'Cormac', for: 'check', formula, compare, dc },
            { structured: true }, roller(...draws)))).toMatchObject({ dc, rolls, outcome });
    });
});

describe('All Tools prompt and tool assembly', () => {
    it.each(['sysprompt.txt', 'sysprompt_legacy.txt'])('keeps %s static when combat begins', file => {
        const raw = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        const settings = { ...RNG_DEFAULTS, allToolsRng: true, diceFunctionTool: true, diceD100Mode: true,
            legacyDiceNaming: true, rngToolD100: true, rngQueueD100: true };
        const before = buildManagedMainPrompt(raw, settings);
        const during = buildManagedMainPrompt(raw, { ...settings, currentMemo: combat });
        expect(before).toBe(during);
        expect(before).toContain('<role>');
        expect(before).toMatch(/<combat>\n<combat_start>\nDeclare all previously-unknown NPC stats.*single parallel `RollFlat` batch\..*never a flat comma list\.\n<\/combat_start>\n\n<combat_flow>[\s\S]*?<\/combat_flow>\n<\/combat>/);
        expect(before).toContain('<constraints>');
        expect(before).not.toContain('[RNG_QUEUE');
        expect(before).not.toContain('RollTheDiceD100');

        const random = vi.fn();
        const results = ['', combat].map(currentMemo => {
            const composed = composePromptContributions({
                managedMain: during,
                components: { 'campaign-config': { value: settings }, tracker: { value: { currentMemo } } },
                rng: { d20: [[1]], d100: [[1]] },
            }, { random });
            expect(composed.rng).toEqual({});
            expect(composed.contributions.some(item => item.kind === 'rng')).toBe(false);
            expect(composed.contributions.some(item => item.kind === 'memo')).toBe(Boolean(currentMemo));
            return buildDiceToolDefinitions(resolvePromptSettings(composed.settings));
        });
        expect(random).not.toHaveBeenCalled();
        expect(results[0]).toEqual(results[1]);
        expect(results[0].map(item => item.function.name)).toEqual(['RollTheDice', 'RollFlat']);
        expect(results[0][0].function.parameters.required).toContain('dc');
        for (const item of results[0]) expect(item.function.parameters).not.toHaveProperty('additionalProperties');
    });

    it('updates custom Main rules while retaining surrounding content', () => {
        const { contributions } = composePromptContributions({
            promptManager: { main: '<style>Short sentences.</style><rng_system>Use the queue.</rng_system><combat>Old combat.</combat>' },
            components: { 'campaign-config': { value: { allToolsRng: true } } },
        });
        expect(contributions.find(item => item.kind === 'managed-main').content)
            .toContain('<style>Short sentences.</style><rng_system> All randomness uses two dice tools');
        expect(contributions.find(item => item.kind === 'managed-main').content).not.toContain('Old combat.');
    });

    it('uses the regular tool display and the targeted label even with legacy naming enabled', () => {
        const snapshot = {
            diceTools: buildDiceToolDefinitions({ allToolsRng: true }),
            components: { 'global-config': { value: { legacyDiceNaming: true } } },
        };
        expect(resolveToolDisplayName('RollTheDice', snapshot)).toBe('Dice Roll (with DC)');
        expect(resolveToolDisplayName('RollFlat', snapshot)).toBe('Dice Roll (flat)');
    });

    it('keeps hybrid combat switching and the original tool response format', () => {
        const hybrid = rngConfigurationChange(RNG_DEFAULTS, { type: 'mode', value: 'hybrid' });
        const allTools = rngConfigurationChange(hybrid, { type: 'mode', value: 'all-tools' });
        expect(rngMode(allTools)).toBe('all-tools');
        expect(rngConfigurationChange(allTools, { type: 'mode', value: 'hybrid' })).toEqual(hybrid);
        expect(buildDiceToolDefinitions(hybrid).map(item => item.function.name)).toEqual(['RollTheDice']);
        expect(buildDiceToolDefinitions({ ...hybrid, currentMemo: combat })).toEqual([]);
        expect(renderDiceToolResult({ who: 'Cormac', for: 'attack', formula: '1d20', dc: 12 }, {}, roller(20)))
            .toBe('Cormac (attack) rolls a 1d20 against DC 12. The result is: 20. Individual rolls: 20 (Result: SUCCESS)');
    });
});

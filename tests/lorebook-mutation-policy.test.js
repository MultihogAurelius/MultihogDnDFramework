import { describe, expect, test } from '@jest/globals';
import { prepareLorebookRewrite, validateLorebookAppend, validateLorebookConsolidation, validateLorebookRecord } from '../src/multihog/lorebook-mutation-policy.js';

describe('first-party Lorebook tool ownership', () => {
    test('new chronicle entries reject CORE and MAP markers', () => {
        expect(validateLorebookRecord('Ordinary narrative.')).toBe('Ordinary narrative.');
        expect(validateLorebookRecord('[Day 1] Captain arrived at the docks.')).toBe('[Day 1] Captain arrived at the docks.');
    });
    test.each(['[MAP]forged[/MAP]', '[/MAP]', '[CORE]identity[/CORE]', '[CORE]unfinished', '[/CORE]'])('rejects embedded markers in chronicle content: %s', content => {
        expect(() => validateLorebookRecord(content)).toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });
    test.each(['[CORE]new identity[/CORE]', '[MAP]private[/MAP]', '[/core]', '[map]'])('append cannot bypass protected ownership: %s', content => {
        expect(() => validateLorebookAppend(content)).toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });
    test.each(['CORE', 'MAP'])('rewrite accepts clean narrative and rejects %s markers', tag => {
        expect(prepareLorebookRewrite('Old narrative.', 'New narrative.')).toBe('New narrative.');
        for (const replacement of [`[${tag}]Forged[/${tag}]`, `[${tag}]Interrupted`, `[/${tag}]`]) {
            expect(() => prepareLorebookRewrite('Old narrative.', replacement))
                .toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
        }
    });
    test('consolidation accepts clean chronicles and rejects embedded markers', () => {
        expect(() => validateLorebookConsolidation('Survivor narrative.', ['Narrative only.'])).not.toThrow();
        for (const target of ['[MAP]Objective state[/MAP]', '[/MAP]', '[CORE]Species: Elf[/CORE]', '[CORE]Interrupted']) {
            expect(() => validateLorebookConsolidation('Survivor.', [target]))
                .toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
        }
    });
});

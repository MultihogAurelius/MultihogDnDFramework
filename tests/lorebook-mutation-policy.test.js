import { describe, expect, test } from '@jest/globals';
import { prepareLorebookRewrite, validateLorebookAppend, validateLorebookConsolidation, validateLorebookRecord } from '../src/multihog/lorebook-mutation-policy.js';

describe('first-party Lorebook tool ownership', () => {
    test('new entries may have one complete identity block, but no objective map block', () => {
        const content = '[CORE]Species: Human[/CORE]\nCaptain.';
        expect(validateLorebookRecord(content)).toBe(content);
        expect(validateLorebookRecord('Ordinary narrative.')).toBe('Ordinary narrative.');
    });
    test.each(['[MAP]forged[/MAP]', '[/MAP]', '[CORE]unfinished', '[/CORE]',
        '[CORE]first[/CORE][CORE]second[/CORE]'])('rejects malformed or unowned new entry content: %s', content => {
        expect(() => validateLorebookRecord(content)).toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });
    test.each(['[CORE]new identity[/CORE]', '[MAP]private[/MAP]', '[/core]', '[map]'])('append cannot bypass protected ownership: %s', content => {
        expect(() => validateLorebookAppend(content)).toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });
    test.each(['CORE', 'MAP'])('rewrite restores existing %s bytes, rejects creation and malformed replacements', tag => {
        const block = `[${tag}]Original $& $1 {{user}}[/${tag}]`;
        expect(prepareLorebookRewrite(`${block}\nOld narrative.`, 'New narrative.')).toContain(block);
        const rewritten = prepareLorebookRewrite(`${block}\nOld narrative.`, `[${tag}]Forged[/${tag}]\nNew narrative.`);
        expect(rewritten).toContain(block);
        expect(rewritten).not.toContain('Forged');
        for (const [original, replacement] of [
            ['Ordinary lore.', `[${tag}]Forged[/${tag}]`],
            [block, `[${tag}]Interrupted`],
            [`[${tag}]Interrupted`, 'New narrative.'],
            [block, `[${tag}]First[/${tag}][${tag}]Interrupted`],
        ]) expect(() => prepareLorebookRewrite(original, replacement))
            .toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
    });
    test('consolidation preserves identity and never discards objective maps', () => {
        const core = '[CORE]Species: Human[/CORE]';
        expect(() => validateLorebookConsolidation(core, [core, 'Narrative only.'])).not.toThrow();
        for (const target of ['[MAP]Objective state[/MAP]', '[/MAP]', '[CORE]Species: Elf[/CORE]', '[CORE]Interrupted']) {
            expect(() => validateLorebookConsolidation(core, [target]))
                .toThrow(expect.objectContaining({ code: 'LOREBOOK_AGENT_INVALID_ACTION' }));
        }
    });
});

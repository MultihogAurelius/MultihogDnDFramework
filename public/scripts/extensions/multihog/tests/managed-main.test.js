import { readFileSync, existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildManagedMainPrompt, resolvePromptSettings } from '../../../multihog/managed-main.js';
import { getMainPromptText, getManagedMainSlot, notifyManagedMainChanged,
    onManagedMainChanged, registerManagedMainResolver, registerManualMainResolver } from '../../../multihog/main-prompt-slot.js';

const raw = '<role>Referee for {{user}}.</role>\n<quests>Shipped quests.</quests>\n<end_of_output_footer>ALWAYS end with:\nDay [X], [HH:MM AM/PM]</end_of_output_footer>\n<CYOA_mode>Choose.</CYOA_mode>\n<constraints>Be consistent.</constraints>';

afterEach(() => {
    registerManagedMainResolver(() => null);
    registerManualMainResolver(() => '');
});

describe('derived managed Main', () => {
    it('fills sparse defaults without persisting or mutating them', () => {
        const values = { syspromptModules: { quests: false }, syspromptSectionOrder: ['base:constraints'] };
        const before = structuredClone(values);
        const content = buildManagedMainPrompt(raw, values);
        expect(content).toContain('<role>');
        expect(content).not.toContain('<quests>');
        expect(content).not.toContain('<CYOA_mode>');
        expect(values).toEqual(before);
        expect(resolvePromptSettings(values).syspromptModules.end_of_output_footer).not.toBe(false);
    });

    it('keeps enabled custom sections in Control Room order and respects unlocked overrides', () => {
        const content = buildManagedMainPrompt(raw, {
            syspromptSectionOrder: ['base:role', 'lib:custom', 'base:quests', 'base:constraints'],
            setup: { syspromptSnippetStates: { custom: true, override: true } },
            syspromptSnippetDatabase: [
                { id: 'custom', tag: 'test', enabled: true, content: '<test>User rules.</test>' },
                { id: 'off', tag: 'off', enabled: false, content: '<off>Never send.</off>' },
                { id: 'override', origin: 'unlocked_base', baseTag: 'quests', enabled: true, content: '<quests>My rules.</quests>' },
            ],
        });
        expect(content.indexOf('<test>')).toBeGreaterThan(content.indexOf('<role>'));
        expect(content.indexOf('<test>')).toBeLessThan(content.indexOf('<quests>'));
        expect(content).toContain('<quests>My rules.</quests>');
        expect(content).not.toContain('Shipped quests');
        expect(content).not.toContain('Never send');
    });

    it('hydrates only the selected campaign activation record from shared catalogs', () => {
        const common = {
            syspromptSnippetDatabase: [{ id: 'local', tag: 'test', scope: 'chat', enabled: true, content: '<test>Campaign-only.</test>' }],
        };
        const selected = buildManagedMainPrompt(raw, { ...common, setup: { version: 4, syspromptSnippetStates: { local: true } } });
        expect(selected).toContain('Campaign-only');
        expect(buildManagedMainPrompt(raw, { ...common, setup: { version: 4, syspromptSnippetStates: {} } })).not.toContain('Campaign-only');
        // Retained obsolete payload fields cannot re-enable cross-campaign activation.
        expect(buildManagedMainPrompt(raw, { ...common, chatSetupLinkEnabled: false,
            customSyspromptLibrary: [{ id: 'local', enabled: true, content: '<test>Leaked projection.</test>' }],
            setup: { version: 4, syspromptSnippetStates: {} } })).not.toContain('Leaked projection');
        expect(buildManagedMainPrompt(raw, { ...common, chatSetupLinkEnabled: false,
            setup: { version: 4, syspromptSnippetStates: { local: true } } })).toContain('Campaign-only');
    });

    it('leaves Main unchanged when Multihog is paused or disabled', () => {
        const content = buildManagedMainPrompt(raw, { enabled: true });
        expect(buildManagedMainPrompt(raw, { enabled: false, paused: true })).toBe(content);
    });

    it('preserves the footer and applies only configured date/time formatting', () => {
        expect(buildManagedMainPrompt(raw)).toContain('Day [X], [HH:MM AM/PM]');
        expect(buildManagedMainPrompt(raw, { use24hTime: true, useDdMmYyFormat: true }))
            .toContain('[DD/MM/YYYY], [HH:MM] (24-hour clock, NO AM/PM)');
    });

    it('derives hybrid RNG from committed combat state without a prompt rewrite', () => {
        const template = '<rng_system>ROLL FORMAT: strict</rng_system>';
        const values = { rngEnabled: true, diceFunctionTool: true };
        expect(buildManagedMainPrompt(template, values)).toContain('call RollTheDice');
        expect(buildManagedMainPrompt(template, { ...values, currentMemo: '[COMBAT] ENEMIES: Ogre [/COMBAT]' }))
            .toContain('[RNG_QUEUE v7.0]');
        expect(buildManagedMainPrompt(template, { ...values, currentMemo: '[COMBAT] END_COMBAT [/COMBAT]' }))
            .toContain('call RollTheDice');
    });

    it.each([
        ['sysprompt_legacy.txt', false, '', false],
        ['sysprompt.txt', true, '', false],
        ['sysprompt.txt', true, '[COMBAT] ENEMIES: Ogre [/COMBAT]', false],
        ['sysprompt.txt', true, '[COMBAT] END_COMBAT [/COMBAT]', true],
        ['sysprompt.txt', true, '[COMBAT] ENEMIES: Ogre [/COMBAT]', true],
    ])('includes the DC scale in %s (tools %s, combat %j, d100 %s)', (file, diceFunctionTool, currentMemo, diceD100Mode) => {
        const template = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        const content = buildManagedMainPrompt(template, { rngEnabled: true, diceFunctionTool, currentMemo, diceD100Mode });
        const rng = content.match(/<rng_system>([\s\S]*?)<\/rng_system>/)?.[1];
        expect(rng?.replace(/\r\n/g, '\n')).toContain([
            'DC SCALE: Trivial 8 | Easy 14 | Moderate 18 | Hard 23 | Severe 28 | Near-impossible 33+',
            'Set DC from the base task shifted by situational context (environment, leverage, NPC disposition/relationship)—fold circumstance into the DC (or skip the roll when context makes the outcome certain).',
        ].join('\n'));
    });

    it.each(['sysprompt.txt', 'sysprompt_legacy.txt'])('builds the shipped %s without a host runtime', file => {
        const template = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        const content = buildManagedMainPrompt(template);
        expect(content).toContain('<role>');
        expect(content).toContain('<end_of_output_footer>');
        expect(content).not.toContain('{{modulesText}}');
        expect(content).not.toContain('<CYOA_mode>');
    });

    it('exposes a cached UI-only slot and returns manual Main in custom mode', () => {
        let content = 'Committed';
        let changes = 0;
        const remove = onManagedMainChanged(() => changes++);
        registerManualMainResolver(() => 'Manual Main');
        registerManagedMainResolver(() => ({ content, readOnly: true }));
        content = 'Pending';
        expect(getMainPromptText()).toBe('Committed');
        notifyManagedMainChanged();
        expect(getMainPromptText()).toBe('Pending');
        expect(changes).toBe(2);
        registerManagedMainResolver(() => null);
        expect(getManagedMainSlot()).toBeNull();
        expect(getMainPromptText()).toBe('Manual Main');
        remove();
    });

    it('removes first-party prompt textarea access and the settings-copy owner', () => {
        for (const file of ['index.js', 'game-systems.js']) {
            expect(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).not.toContain('main_prompt_quick_edit_textarea');
        }
        expect(existsSync(new URL('../src/state/main-prompt-owner.js', import.meta.url))).toBe(false);
        const manager = readFileSync(new URL('../../../PromptManager.js', import.meta.url), 'utf8');
        expect(manager).toContain('textarea.readOnly = Boolean(derived)');
        expect(manager).toContain("if (promptId === 'main' && getManagedMainSlot()) return;");
    });

    it('cannot fail an acknowledged save or resurrect native Main after a preview error', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            registerManualMainResolver(() => 'Stale native prompt');
            expect(() => registerManagedMainResolver(() => { throw new Error('Malformed preview'); })).not.toThrow();
            expect(getManagedMainSlot()).toMatchObject({ content: '', readOnly: true, error: expect.any(String) });
            expect(getMainPromptText()).toBe('');
            expect(log).toHaveBeenCalledOnce();
        } finally { log.mockRestore(); }
    });
});

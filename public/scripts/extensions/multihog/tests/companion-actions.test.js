import { describe, expect, it } from 'vitest';

describe('Adventure Companion fallback actions', () => {
    it('treats natural requests and underspecified demos as action intent', async () => {
        const { COMPANION_PERSONA, COMPANION_ACTION_TOOLS } = await import('../../../multihog/companion-contract.js');

        expect(COMPANION_PERSONA).toContain('Actions — these four ONLY (hard limit):');
        expect(COMPANION_PERSONA).toContain('Map Updater');
        expect(COMPANION_PERSONA).toContain('You have no other action surface.');
        expect(COMPANION_PERSONA).toContain('never invent a UI workflow');
        expect(COMPANION_PERSONA).toContain('They do not need exact wording, command syntax, magic phrases');
        expect(COMPANION_PERSONA).toContain('A request to demonstrate or test your action capability is authorization.');
        expect(COMPANION_PERSONA).toContain('choose one small, harmless, clearly labeled demo addition');
        expect(COMPANION_PERSONA).toContain('Brainstorming, theories, casual possibilities');
        expect(COMPANION_ACTION_TOOLS[0].function.description).toContain('ordinary conversational language');
        expect(COMPANION_ACTION_TOOLS[1].function.description).toContain('ordinary conversational language');
        expect(COMPANION_ACTION_TOOLS[2].function.name).toBe('command_map_updater');
        expect(COMPANION_ACTION_TOOLS[3].function.name).toBe('act_for_user');
        expect(COMPANION_ACTION_TOOLS).toHaveLength(4);
    });

    it('extracts Map Updater commands from fallback tags', async () => {
        const { parseCompanionFallbackActions } = await import('../../../multihog/companion-contract.js');
        const parsed = parseCompanionFallbackActions(
            '<companion_action type="map_updater">REMOVE_ASSET the tipped chair clutter asset.</companion_action>',
        );
        expect(parsed.actions).toEqual([{
            name: 'command_map_updater',
            instruction: 'REMOVE_ASSET the tipped chair clutter asset.',
        }]);
    });

    it('extracts State Tracker and Lorebook Agent commands in order', async () => {
        const { parseCompanionFallbackActions } = await import('../../../multihog/companion-contract.js');
        const parsed = parseCompanionFallbackActions(`
I can take care of both.
<companion_action type="state_tracker">Set the player's gold to 40.</companion_action>
<companion_action type='lorebook_agent'>Record the masked woman as an important NPC.</companion_action>
        `);

        expect(parsed.actions).toEqual([
            {
                name: 'command_state_tracker',
                instruction: "Set the player's gold to 40.",
            },
            {
                name: 'command_lorebook_agent',
                instruction: 'Record the masked woman as an important NPC.',
            },
        ]);
        expect(parsed.visibleText).toBe('I can take care of both.');
    });

    it('does not turn ordinary brainstorming into an action', async () => {
        const { parseCompanionFallbackActions } = await import('../../../multihog/companion-contract.js');
        const parsed = parseCompanionFallbackActions('Maybe the masked woman is secretly royalty.');

        expect(parsed.actions).toEqual([]);
        expect(parsed.visibleText).toBe('Maybe the masked woman is secretly royalty.');
    });

    it('ignores empty action instructions', async () => {
        const { parseCompanionFallbackActions } = await import('../../../multihog/companion-contract.js');
        const parsed = parseCompanionFallbackActions('<companion_action type="state_tracker">   </companion_action>');

        expect(parsed.actions).toEqual([]);
        expect(parsed.visibleText).toBe('');
    });

    it('parses fallback act-for-user actions', async () => {
        const { parseCompanionFallbackActions } = await import('../../../multihog/companion-contract.js');
        const parsed = parseCompanionFallbackActions(
            '<companion_action type="act_for_user">{"choice_index":2}</companion_action>',
        );

        expect(parsed.actions).toEqual([{
            name: 'act_for_user',
            choice_index: 2,
            action_text: '',
        }]);
        expect(parsed.visibleText).toBe('');
    });

    it('replaces a dry player-turn receipt with organic local commentary', async () => {
        const { formatPlayerTurnCommentary } = await import('../../../multihog/companion-contract.js');

        const reply = formatPlayerTurnCommentary(
            { name: 'act_for_user', action_text: 'Silas kicks the door open and levels his gun.' },
            'Submitted player action: Silas kicks the door open and levels his gun.',
            [{ action: 'Player Turn', success: true, status: 'submitted', message: 'Submitted player action.', terminal: true }],
        );

        expect(reply).toBe('Subtlety has officially left the building. Let’s see who flinches first.');
        expect(reply).not.toContain('Submitted');
        expect(reply).not.toContain('✓');
    });
});

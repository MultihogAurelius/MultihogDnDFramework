import { describe, expect, test } from '@jest/globals';
import { buildDefaultSettings } from '../public/scripts/extensions/multihog/src/state/defaults.js';
import { composeLorebookAgentPrompt } from '../src/multihog/lorebook-agent-prompt.js';

function compose(overrides = {}, manual = false) {
    return composeLorebookAgentPrompt({ settings: Object.assign(buildDefaultSettings(), overrides), manual,
        categories: ['NPC', 'LOC', 'TEST'], npcBook: 'Human-readable People', locationBook: 'Places $& {{literal}}' });
}

describe('committed Lorebook Agent prompt composer', () => {
    test('factory NPC instructions follow each committed campaign without overwriting custom instruction text', () => {
        const a = compose({ npcMajorWords: 300, npcMinorWords: 100, npcRelationshipBars: true, npcRelationshipMax: 250 });
        const b = compose({ npcMajorWords: 200, npcMinorWords: 80, npcRelationshipBars: false, npcRelationshipMax: 50 });
        expect(a.system).toContain('total exactly 300 words'); expect(b.system).toContain('total exactly 200 words');
        expect(a.system).not.toContain('total exactly 225 words');
        const defaults = buildDefaultSettings(); defaults.routerModules.npc.instruction = 'Literal custom NPC instructions {{user}}.';
        const custom = compose({ ...defaults, npcMajorWords: 450 });
        expect(custom.system).toContain('Literal custom NPC instructions {{user}}.');
        expect(custom.system).not.toContain('total exactly 450 words');
    });
    test('includes shared policy, enabled field instructions and authoritative compact-ID contract', () => {
        const result = compose({ routerMaxActivations: 7, npcRelationshipBars: true,
            routerCustomTags: [{ tag: 'TEST', enabled: true, instruction: 'Preserve custom facts.' },
                { tag: 'HIDDEN', enabled: false, instruction: 'Disabled instruction.' }] });
        expect(result.system).toContain('Maximum Active Entities: **7**');
        expect(result.system).toContain('## NPC CORE UPDATES');
        expect(result.system).toContain('## DO NOT RE-RECORD EXISTING ENTITIES');
        expect(result.system).toContain('## NPC RELATIONSHIPS');
        expect(result.system).toContain('AUTOMATIC PASS RESTRICTION');
        expect(result.system).toContain('TEST: Preserve custom facts.');
        expect(result.system).not.toContain('Disabled instruction.');
        expect(result.system).toContain('"$record:0"');
        expect(result.system).toContain('exactly "PC"');
        expect(result.system).toContain('Places $& {{literal}}');
        expect(result.system).toContain('" :: "');
        expect(result.mechanicalContext).toBe('');
    });

    test('expands only runtime slots and never consumes custom macros or literal replacement syntax', () => {
        const settings = { routerCampaignPrefix: 'Root $& $1', routerSystemPromptTemplate: 'Base {{campaignRoot}} {{char}} {{user}} {{custom}}',
            routerAgentSharedContextTemplate: 'Shared {{campaignNpcBook}} {{autoPassRestriction}}',
            routerManualPassRestrictionTemplate: 'Manual {{eligibleCoreFields}} $&',
            npcCoreSections: [{ name: 'Oath', enabled: true }] };
        const before = structuredClone(settings);
        const result = compose(settings, true);
        expect(result.system).toContain('Base Root $& $1 {{char}} {{user}} {{custom}}');
        expect(result.system).toContain('Shared Human-readable People Manual');
        expect(result.system).toContain('$&');
        expect(settings).toEqual(before);
    });

    test('supplies canonical combat and party blocks only when committed mechanical state exists', () => {
        const result = compose({ currentMemo: '[COMBAT]\nSera: 12/12 HP\n[/COMBAT]\n[PARTY]\nSera: level 2\n[/PARTY]' });
        expect(result.system).toContain('## COMBAT PROFILE (mechanical stats provided this turn)');
        expect(result.system).toContain('`record.fields["Combat Profile"]`');
        expect(result.mechanicalContext).toContain('## ACTIVE COMBAT STATE\n[COMBAT]');
        expect(result.mechanicalContext).toContain('Sera: 12/12 HP');
        expect(result.mechanicalContext).toContain('## PARTY MECHANICAL STATE');
        expect(compose().system).not.toContain('## COMBAT PROFILE (mechanical stats provided this turn)');
    });

    test('directs new records to structured fields, including older saved prompt examples', () => {
        const result = compose({ routerSystemPromptTemplate: 'Example {"content": "[CORE]\\nSpecies: …\\n[/CORE]"}' });
        expect(result.system).toContain('Example {"fields": {"Species": "Human"}}');
        expect(result.system).toContain('For new NPC records, use the exact field names below as keys in record.fields');
        expect(result.system).toContain('For a new location, put a short permanent description');
        expect(result.system).not.toContain('The Description field inside the [[ ]] tags MUST start directly');
        expect(result.system).not.toContain('New records may contain one complete CORE block');
    });

    test('manual policy and relationship fragments remain editable, disabled bars add no relationship guidance', () => {
        const result = compose({ routerManualPassRestrictionTemplate: 'Custom manual policy {{eligibleCoreFields}}',
            routerExistingNpcNudgeTemplate: 'Custom chronicle policy.', npcRelationshipBars: false }, true);
        expect(result.system).toContain('Custom manual policy');
        expect(result.system).toContain('Custom chronicle policy.');
        expect(result.system).not.toContain('## NPC RELATIONSHIPS');
        expect(result.system).not.toContain('AUTOMATIC PASS RESTRICTION');
    });
});

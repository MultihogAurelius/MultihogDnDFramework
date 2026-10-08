import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { extractCharacterBlock, extractPartyBlock } from '../src/state/router-utils.js';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const defaultsSource = readFileSync(new URL('../src/state/defaults.js', import.meta.url), 'utf8');
const storeSource = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
const registrySource = readFileSync(new URL('../../../multihog/schema-registry.js', import.meta.url), 'utf8');
const characterCreatorSource = readFileSync(new URL('../character-creator.js', import.meta.url), 'utf8');

describe('extractCharacterBlock', () => {
    it('extracts a [CHARACTER] block from the memo', () => {
        const memo = '[TIME]Day 1[/TIME]\n[CHARACTER]\nHero: 10/10 HP\nGear: Sword [E]\n[/CHARACTER]\n[XP]1[/XP]';
        expect(extractCharacterBlock(memo)).toBe('[CHARACTER]Hero: 10/10 HP\nGear: Sword [E][/CHARACTER]');
    });

    it('returns null when the block is missing', () => {
        expect(extractCharacterBlock('[TIME]Day 1[/TIME]')).toBeNull();
        expect(extractCharacterBlock('')).toBeNull();
        expect(extractCharacterBlock(null)).toBeNull();
    });
});

describe('extractPartyBlock', () => {
    it('extracts a [PARTY] block from the memo', () => {
        const memo = '[CHARACTER]Hero[/CHARACTER]\n[PARTY]\nElara (Ranger): 26/45 HP\nCombat: BAB: +3\n[/PARTY]\n[XP]1[/XP]';
        expect(extractPartyBlock(memo)).toBe('[PARTY]Elara (Ranger): 26/45 HP\nCombat: BAB: +3[/PARTY]');
    });

    it('returns null when the block is missing', () => {
        expect(extractPartyBlock('[CHARACTER]Hero[/CHARACTER]')).toBeNull();
        expect(extractPartyBlock('')).toBeNull();
        expect(extractPartyBlock(null)).toBeNull();
    });
});

describe('committed PC [CHARACTER] context wiring', () => {
    it('does not define an obsolete one-shot seed flag', () => {
        expect(defaultsSource).not.toContain('pcCharacterBlockSeeded');
    });

    it('does not persist a one-shot seed flag with the campaign', () => {
        expect(registrySource).not.toContain('pcCharacterBlockSeeded');
        expect(storeSource).toContain('mergeCampaignComponents(data.campaign)');
    });

    it('reads the current committed CHARACTER block for every server pass', () => {
        expect(routerSource).not.toContain('pcCharacterBlockSeeded');
        const context = readFileSync(new URL('../../../../../src/multihog/lorebook-agent-context.js', import.meta.url), 'utf8');
        expect(context).toContain('extractCharacterBlock(settings.currentMemo)');
        expect(context).toContain('## PLAYER CHARACTER SHEET (committed reference)');
    });
});

describe('Player Card approval responsiveness', () => {
    it('does not block approval on the Campaign Records refresh', () => {
        expect(characterCreatorSource).toContain('void refreshAgentManifestNow().catch(error =>');
        expect(characterCreatorSource).not.toContain('await refreshAgentManifestNow();');
    });
});

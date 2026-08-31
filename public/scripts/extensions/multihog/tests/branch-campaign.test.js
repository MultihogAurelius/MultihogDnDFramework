import { describe, expect, it } from 'vitest';
import {
    cloneCampaignDocument,
    remapBookKeyedKey,
    remapBookKeyedList,
    remapBookKeyedMap,
} from '../src/features/chat/branch-campaign-utils.js';

describe('branch campaign key remapping', () => {
    const rename = { Eldoria_NPCs: 'Eldoria_Branch_NPCs', Eldoria: 'Eldoria_Branch' };

    it('rewrites book::uid keys onto cloned book names', () => {
        expect(remapBookKeyedKey('Eldoria_NPCs::42', rename)).toBe('Eldoria_Branch_NPCs::42');
        expect(remapBookKeyedKey('Eldoria', rename)).toBe('Eldoria_Branch');
        expect(remapBookKeyedKey('Other_NPCs::1', rename)).toBe('Other_NPCs::1');
        expect(remapBookKeyedKey('Eldoria_NPCs::42', {})).toBe('Eldoria_NPCs::42');
    });

    it('rewrites relationship maps without mutating the source', () => {
        const source = {
            'Eldoria_NPCs::7': { friendship: 18, affection: -4 },
            'Other_NPCs::3': { friendship: 1, affection: 0 },
        };
        const remapped = remapBookKeyedMap(source, rename);

        expect(remapped).toEqual({
            'Eldoria_Branch_NPCs::7': { friendship: 18, affection: -4 },
            'Other_NPCs::3': { friendship: 1, affection: 0 },
        });
        expect(source['Eldoria_NPCs::7'].friendship).toBe(18);
        remapped['Eldoria_Branch_NPCs::7'].friendship = 99;
        expect(source['Eldoria_NPCs::7'].friendship).toBe(18);
        expect(remapBookKeyedList(['Eldoria_NPCs::7', 'Eldoria'], rename))
            .toEqual(['Eldoria_Branch_NPCs::7', 'Eldoria_Branch']);
    });
});

describe('SQLite campaign document clone', () => {
    it('copies and remaps the complete campaign without mutating its source', () => {
        const source = {
            currentMemo: '[CHARACTER]Hero[/CHARACTER]',
            campaignBooks: ['Eldoria_NPCs'],
            activeRouterKeys: ['NPC:7'],
            npcRelationshipValues: { 'NPC:7': { friendship: 22, affection: 9 } },
            npcRelationshipLog: { 'NPC:7': [{ field: 'friendship', delta: 2, newValue: 22 }] },
        };
        const copy = cloneCampaignDocument(source, 'source_Branch_1',
            { Eldoria_NPCs: 'source_Branch_1_NPCs' }, { 'NPC:7': 'NPC:19' }, 'scope-branch');

        expect(copy.npcRelationshipValues).toEqual({
            'NPC:19': { friendship: 22, affection: 9 },
        });
        expect(copy.npcRelationshipLog).toEqual({
            'NPC:19': [{ field: 'friendship', delta: 2, newValue: 22 }],
        });
        expect(copy.activeRouterKeys).toEqual(['NPC:19']);
        expect(copy.campaignBooks).toEqual(['source_Branch_1_NPCs']);
        expect(copy.lorebookScopeId).toBe('scope-branch');
        copy.npcRelationshipValues['NPC:19'].friendship = 99;
        expect(source.npcRelationshipValues['NPC:7'].friendship).toBe(22);
    });
});

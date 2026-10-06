import { describe, expect, test } from '@jest/globals';
import { buildRelationshipEffects, extractNarratorRelationshipCommands } from '../src/multihog/relationship-effects.js';

const catalog = [{ id: 'NPC:1', category: 'NPC', label: '[Active] Sera Venn', keys: ['Captain Venn'] },
    { id: 'NPC:2', category: 'NPC', label: 'Ser Holdyn', keys: ['Holdyn'] },
    { id: 'LOC:3', category: 'LOC', label: 'Dock', keys: ['Captain Venn'] }];
const commands = (npc, delta = 5, field = 'friendship') => [{ npc, delta, field }];
const settings = { npcRelationshipMax: 10 };

describe('scoped Tracker relationship effects', () => {
    test('parses the actual Narrator inline awards without inferring changes from prose', () => {
        expect(extractNarratorRelationshipCommands('*(Friendship: Sera Venn +10 — saved her life)*\n'
            + '*(Affection: Captain Venn -2)*\nFriendship grew. (Friendship: Nobody 7)\n'
            + '[RELATIONS]\nfriendship+3 Missing\n[/RELATIONS]')).toEqual([
            { field: 'friendship', npc: 'Sera Venn', delta: 10, reason: 'saved her life' },
            { field: 'affection', npc: 'Captain Venn', delta: -2 },
        ]);
    });
    test.each(['NPC:1', 'Sera Venn', 'Captain Venn', 'Sera'])('resolves %s to an immutable NPC ID', npc => {
        const result = buildRelationshipEffects({}, commands(npc), catalog, settings, 'state_tracker', 100);
        expect(result.applied).toBe(1);
        expect(result.operations[0].value).toEqual({ 'NPC:1': { friendship: 5, affection: 0 } });
        expect(result.operations[1].value['NPC:1'][0]).toMatchObject({ timestamp: 100, source: 'state_tracker' });
    });

    test('clamps scores, retains 50 log rows and never mutates the captured state', () => {
        const tracker = { npcRelationshipValues: { 'NPC:1': { friendship: 9 } },
            npcRelationshipLog: { 'NPC:1': Array.from({ length: 50 }, (_, i) => ({ timestamp: i })) } };
        const result = buildRelationshipEffects(tracker, commands('NPC:1', 200), catalog, settings);
        expect(result.operations[0].value['NPC:1'].friendship).toBe(10);
        expect(result.operations[1].value['NPC:1']).toHaveLength(50);
        expect(tracker.npcRelationshipValues['NPC:1'].friendship).toBe(9);
        expect(tracker.npcRelationshipLog['NPC:1'][0].timestamp).toBe(0);
    });

    test('unknown, non-NPC and ambiguous entities cannot create arbitrary state keys', () => {
        const ambiguous = [...catalog, { id: 'NPC:4', category: 'NPC', label: 'Another captain', keys: ['Captain Venn'] }];
        const result = buildRelationshipEffects({}, [...commands('Captain Venn'), ...commands('Missing'), ...commands('LOC:3')], ambiguous, settings);
        expect(result.operations).toEqual([]);
        expect(result.unresolved).toEqual([{ npc: 'Captain Venn', reason: 'ambiguous' },
            { npc: 'Missing', reason: 'unresolved' }, { npc: 'LOC:3', reason: 'unresolved' }]);
    });
});

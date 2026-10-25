import { describe, expect, test } from '@jest/globals';
import { reconcileMemoActorBindings, validateMemoActorBindings, memoHistoryValue, memoHistoryText, decodeMemoHistory, prepareMemoActorRename } from '../src/multihog/memo-actors.js';

const memo = name => `[PARTY]\n${name}: 10/12 HP\n[/PARTY]`;
describe('database-owned memo actor bindings', () => {
    test('bounded memo history preserves exact quest rows without aliasing or accepting malformed archives', () => {
        const quests = [{ id: 'quest-a', status: 'completed', custom: { preserve: true } }];
        const snapshot = memoHistoryValue({ currentMemo: 'Memo', quests });
        const restored = decodeMemoHistory(snapshot);
        expect(restored.quests).toEqual(quests); expect(restored.quests[0]).not.toBe(quests[0]);
        expect(memoHistoryText(snapshot)).toBe('Memo'); expect(decodeMemoHistory('Empty').quests).toEqual([]);
        for (const invalid of [null, {}, [{ status: 'active' }]]) {
            expect(() => decodeMemoHistory({ ...snapshot, quests: invalid })).toThrow('Quest history');
            expect(() => memoHistoryText({ ...snapshot, quests: invalid })).toThrow('Quest history');
        }
    });
    test('bounded memo history carries an independent combat display archive and verifies its shape', () => {
        const tracker = { currentMemo: '[COMBAT]\nROUND 2\n[/COMBAT]', combatDefeatedUi: [{ name: 'Bandit', content: 'Bandit: 0/10 HP\nStatus: Defeated' }] };
        const snapshot = memoHistoryValue(tracker), restored = decodeMemoHistory(snapshot);
        expect(restored.combatDefeatedUi).toEqual(tracker.combatDefeatedUi); expect(restored.combatDefeatedUi).not.toBe(tracker.combatDefeatedUi);
        expect(decodeMemoHistory('No combat').combatDefeatedUi).toEqual([]);
        expect(() => decodeMemoHistory({ ...snapshot, combatDefeatedUi: [{ name: 1, content: 'Invalid' }] })).toThrow('Combat display history');
        expect(() => memoHistoryText({ ...snapshot, combatDefeatedUi: 'Invalid' })).toThrow('Combat display history');
        expect(() => decodeMemoHistory({ ...snapshot, combatDefeatedUi: null })).toThrow('Combat display history');
    });
    test('same live roster identity survives case, spacing and bench movement, not a changed name or parenthetical qualifier', () => {
        const prior = { currentMemo: memo('Sera'), memoActorBindings: reconcileMemoActorBindings({}, memo('Sera')) };
        const id = Object.keys(prior.memoActorBindings)[0];
        expect(Object.keys(reconcileMemoActorBindings(prior, '[BENCHED PARTY]\n SERA : 9/12 HP\n[/BENCHED PARTY]'))).toEqual([id]);
        expect(Object.keys(reconcileMemoActorBindings(prior, memo('Sera (Mage)')))).not.toEqual([id]);
        expect(Object.keys(reconcileMemoActorBindings(prior, memo('Captain Venn')))).not.toEqual([id]);
    });
    test('empty components remain sparse, while versioned history restores exact actor UUIDs', () => {
        expect(memoHistoryValue({ currentMemo: 'No roster' })).toBe('No roster');
        const tracker = { currentMemo: memo('Sera'), memoActorBindings: reconcileMemoActorBindings({}, memo('Sera')) };
        const snapshot = memoHistoryValue(tracker);
        expect(memoHistoryText(snapshot)).toBe(tracker.currentMemo);
        expect(decodeMemoHistory(snapshot).memoActorBindings).toEqual(tracker.memoActorBindings);
    });
    test('forged IDs, duplicate aliases, oversized labels and malformed history fail closed', () => {
        const bindings = reconcileMemoActorBindings({}, memo('Sera'));
        const id = Object.keys(bindings)[0];
        for (const invalid of [[], { sera: { label: 'Sera' } }, { [id]: { label: 'Sera', description: 'Forged' } },
            { [id]: { label: 'x'.repeat(501) } }, { ...bindings, '11111111-1111-4111-8111-111111111111': { label: 'SERA' } }]) {
            expect(() => validateMemoActorBindings(invalid)).toThrow(expect.objectContaining({ code: 'MEMO_ACTOR_BINDINGS_INVALID' }));
        }
        expect(() => decodeMemoHistory({ version: 2, memo: 'text', memoActorBindings: [] })).toThrow();
    });
    test('an explicit rename owns matching roster headers only and rejects another live identity', () => {
        const text = '[PARTY]\n- Sera: 10/12 HP, friend of Sera\nAsh: 5/5 HP\n[/PARTY]\n[NOTES]\nSera is mentioned here.\n[/NOTES]';
        const tracker = { currentMemo: text, memoActorBindings: reconcileMemoActorBindings({}, text) };
        const id = Object.entries(tracker.memoActorBindings).find(([, actor]) => actor.label === 'Sera')[0];
        const result = prepareMemoActorRename(tracker, id, 'Captain Venn');
        expect(result.memo).toContain('- Captain Venn: 10/12 HP, friend of Sera');
        expect(result.memo).toContain('Sera is mentioned here.');
        expect(result.bindings[id].label).toBe('Captain Venn');
        expect(() => prepareMemoActorRename(tracker, id, 'Ash')).toThrow(expect.objectContaining({ code: 'MEMO_ACTOR_LABEL_CONFLICT' }));
        expect(() => prepareMemoActorRename(tracker, id, 'Injected\nline')).toThrow();
    });
});

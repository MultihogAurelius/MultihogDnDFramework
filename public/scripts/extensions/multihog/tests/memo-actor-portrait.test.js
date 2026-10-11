import { describe, expect, it, vi } from 'vitest';
vi.mock('../memo-processor.js', () => ({ decodeHtml: value => value }));
vi.mock('../../../multihog/visual-reference-clear.js', () => ({ clearCampaignVisualReferences: vi.fn() }));
import { findMemoActorId, memoActorSelector } from '../../../multihog/memo-actor-identity.js';
import { lookupCustomPortraitSrc } from '../portrait-storage.js';

const actorId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const settings = () => ({
    memoActorBindings: { [actorId]: { label: 'Sera (Captain)' } },
    customPortraits: { Sera: 'wrong-name-image', 'Sera (Captain)': 'wrong-name-image' },
    visualReferencesByActorId: { [actorId]: { actorId, available: true, reference: 'actor-image' } },
    visualReferencesByEntryId: { 'NPC:5': { category: 'NPC', available: true, reference: 'npc-image' } },
});

describe('committed memo actor portrait identities', () => {
    it('matches case and spacing but never removes identity qualifiers', () => {
        expect(findMemoActorId(settings().memoActorBindings, ' SERA   (Captain) ')).toBe(actorId);
        expect(findMemoActorId(settings().memoActorBindings, 'Sera')).toBeNull();
        expect(findMemoActorId({ [actorId]: { label: 'Sera' }, [otherId]: { label: 'SERA' } }, 'Sera')).toBeNull();
    });
    it('uses committed actor identity instead of the name map', () => {
        expect(memoActorSelector(settings().memoActorBindings, 'Sera (Captain)')).toEqual({ kind: 'actor', actorId });
        expect(() => memoActorSelector(settings().memoActorBindings, 'Sera')).toThrow(expect.objectContaining({ code: 'MEMO_ACTOR_IDENTITY_REQUIRED' }));
        expect(lookupCustomPortraitSrc(settings(), 'Sera (Captain)')).toBe('actor-image');
        expect(lookupCustomPortraitSrc(settings(), 'Renamed', undefined, null, actorId)).toBe('actor-image');
    });
    it('never borrows a same-name picture for missing, unavailable or substituted actors', () => {
        const value = settings();
        expect(lookupCustomPortraitSrc(value, 'Sera', undefined, null, otherId)).toBe('');
        value.visualReferencesByActorId[actorId].available = false;
        expect(lookupCustomPortraitSrc(value, 'Sera (Captain)')).toBe('');
        value.visualReferencesByActorId[actorId] = { actorId: otherId, available: true, reference: 'wrong' };
        expect(lookupCustomPortraitSrc(value, 'Sera (Captain)')).toBe('');
    });
    it('keeps explicit lore identity distinct from an actor with the same label', () => {
        expect(lookupCustomPortraitSrc(settings(), 'Sera (Captain)', undefined, 'NPC:5')).toBe('npc-image');
        expect(lookupCustomPortraitSrc(settings(), 'Sera (Captain)', undefined, 'NPC:missing')).toBe('');
    });
    it('keeps explicit player reads separate from same-name roster actors and lore', () => {
        const value = settings();
        value.visualReferencesBySubjectId = { player: { available: true, category: 'PLAYER', reference: 'player-image' } };
        expect(lookupCustomPortraitSrc(value, 'Sera (Captain)', undefined, null, null, 'player')).toBe('player-image');
        value.visualReferencesBySubjectId = {};
        expect(lookupCustomPortraitSrc(value, 'Sera (Captain)', undefined, null, null, 'player')).toBe('');
    });
});

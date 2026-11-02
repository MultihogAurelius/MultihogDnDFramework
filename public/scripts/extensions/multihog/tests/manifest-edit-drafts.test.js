import { expect, it, vi } from 'vitest';
vi.mock('../../../multihog/lore-catalog.js', () => ({ readManifestPinTarget: entry => entry?.target }));
import { createManifestDraftStore } from '../../../multihog/manifest-edit-drafts.js';
const item = (chatId, id = 'NPC:3') => ({ id, target: { chatId, id } });
const store = () => createManifestDraftStore({ targetFor: entry => entry?.target });

it('separates drafts for the same shared entry in different campaigns', () => {
    const drafts = store(), a = item('chat-a'), b = item('chat-b');
    drafts.set(a, { content: 'A' }); drafts.set(b, { content: 'B' });
    expect(drafts.get(a)).toEqual({ content: 'A' }); expect(drafts.get(b)).toEqual({ content: 'B' });
    drafts.discard('chat-a', 'NPC:3');
    expect(drafts.has(a)).toBe(false); expect(drafts.has(b)).toBe(true);
});
it('copies and freezes form text without providing a writable campaign object', () => {
    const drafts = store(), a = item('chat-a'), text = { content: 'Draft', keys: 'Sera', comment: 'Captain' };
    drafts.set(a, text); text.content = 'Changed outside';
    expect(drafts.get(a).content).toBe('Draft'); expect(Object.isFrozen(drafts.get(a))).toBe(true);
    expect(Object.isFrozen(drafts)).toBe(true); expect(drafts.delete(a)).toBe(true); expect(drafts.get(a)).toBeUndefined();
});
it('requires an inspected matching identity and accepts only draft text fields', () => {
    const drafts = store();
    for (const target of [{ id: 'NPC:3' }, { id: 'NPC:4', target: { chatId: 'chat', id: 'NPC:3' } }]) {
        expect(() => drafts.set(target, { content: 'Draft' })).toThrow('inspected'); expect(drafts.get(target)).toBeUndefined();
    }
    for (const value of [{ content: {} }, { revision: '3' }, { arbitraryCampaign: 'data' }]) {
        expect(() => drafts.set(item('chat-a'), value)).toThrow('text-only');
    }
});

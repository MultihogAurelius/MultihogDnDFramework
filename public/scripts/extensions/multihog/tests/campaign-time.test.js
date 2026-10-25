import { beforeEach, describe, expect, it, vi } from 'vitest';
const target = vi.hoisted(() => ({ chat: { state: 'loaded', chatId: 'chat-a' } }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => target.chat }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
import { readStateComponent } from '../src/state/sqlite-state-store.js';
import { formatCurrentCampaignTime } from '../../../multihog/campaign-time.js';

describe('acknowledged campaign time rendering', () => {
    beforeEach(() => { target.chat = { state: 'loaded', chatId: 'chat-a' }; vi.clearAllMocks();
        readStateComponent.mockReturnValue({ scopeId: 'chat-a', value: { use24hTime: true, useDdMmYyFormat: false } }); });
    it('reads only the two scheduler flags for the immutable loaded chat', () => {
        expect(formatCurrentCampaignTime(870)).toBe('Day 1, 14:30');
        expect(readStateComponent).toHaveBeenCalledWith('scheduler', { chatId: 'chat-a', fields: ['use24hTime', 'useDdMmYyFormat'] });
    });
    it('does not reuse another campaign policy while unloaded or mismatched', () => {
        target.chat = { state: 'unloaded' }; expect(formatCurrentCampaignTime(870)).toBe('Day 1, 02:30 PM'); expect(readStateComponent).not.toHaveBeenCalled();
        target.chat = { state: 'loaded', chatId: 'chat-b' }; expect(() => formatCurrentCampaignTime(870)).toThrow('not loaded');
    });
});

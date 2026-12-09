import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCampaignPlayer } from '../src/state/player-identity.js';
import { isCampaignPlayerMessage, readCampaignChatPlayer } from '../../../multihog/campaign-chat-player.js';

const read = vi.hoisted(() => ({ identity: vi.fn(), component: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: read.identity }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: read.component }));
vi.mock('../portrait-storage.js', () => ({ lookupCustomPortraitSrc: visuals => visuals.visualReferencesBySubjectId.pc.reference }));

describe('campaign player identity', () => {
    it('prefers the PC Card and keeps the original name and biography', () => {
        expect(resolveCampaignPlayer({
            playerCharacter: { name: ' Sera O\'Rinn ', bio: ' An exiled ranger. ' },
            currentMemo: '[CHARACTER] Old Name (Fighter): 10/10 HP [/CHARACTER]',
        })).toEqual({ name: "Sera O'Rinn", bio: 'An exiled ranger.' });
    });

    it.each([
        ['Kieran Coppervein (Forgecleric): 104/104 HP', 'Kieran Coppervein'],
        ['Name: Sera | Class: Ranger', 'Sera'],
        ['((HP)) Sera: 10/10 HP', 'Sera'],
        ['Sera', 'Sera'],
        ['Combat: BAB +3', ''],
        ['Fuel: 20', ''],
    ])('reads the Tracker player from %s without a PC Card', (sheet, name) => {
        expect(resolveCampaignPlayer({ currentMemo: `[CHARACTER]\n${sheet}\n[/CHARACTER]` })).toEqual({ name, bio: '' });
    });

    it('reads only the loaded campaign and uses the committed player portrait', () => {
        read.identity.mockReturnValue({ state: 'loaded', chatId: 'kieran-chat' });
        read.component.mockImplementation((component, options) => {
            if (component === 'global-config') return { value: { enabled: true } };
            expect(options.chatId).toBe('kieran-chat');
            if (component === 'tracker') return { value: { playerCharacter: { name: 'Kieran Coppervein' } } };
            return { value: { visualReferencesBySubjectId: { pc: { reference: '/user/images/kieran.png' } } } };
        });
        expect(readCampaignChatPlayer({ portrait: true })).toEqual({
            name: 'Kieran Coppervein', bio: '', portrait: '/user/images/kieran.png',
        });
    });

    it('uses the native path when the campaign is unavailable or Multihog is off', () => {
        read.identity.mockReturnValue({ state: 'loading', chatId: 'other-chat' });
        expect(readCampaignChatPlayer({ portrait: true })).toBeNull();
        expect(read.component).not.toHaveBeenCalled();
        read.identity.mockReturnValue({ state: 'loaded', chatId: 'other-chat' });
        read.component.mockReturnValue({ value: { enabled: false } });
        expect(readCampaignChatPlayer()).toBeNull();
        expect(read.component).toHaveBeenCalledTimes(1);
    });

    it('inherits the portrait for prior persona-backed PC messages and new PC messages', () => {
        const player = { name: 'Kieran Coppervein' };
        const legacy = { name: 'KIERAN COPPERVEIN', is_user: true, force_avatar: '/thumbnail?type=persona&file=placeholder.png' };
        expect(isCampaignPlayerMessage(legacy, player)).toBe(true);
        expect(isCampaignPlayerMessage({ ...legacy, name: 'Other player' }, player)).toBe(false);
        expect(isCampaignPlayerMessage({ ...legacy, force_avatar: '/custom/other.png' }, player)).toBe(false);
        expect(isCampaignPlayerMessage({ ...legacy, is_user: false }, player)).toBe(false);
        expect(isCampaignPlayerMessage({ name: 'Before Rename', is_user: true, extra: { multihogPlayer: true } }, player)).toBe(true);
    });
});

beforeEach(() => {
    read.identity.mockReset();
    read.component.mockReset();
});

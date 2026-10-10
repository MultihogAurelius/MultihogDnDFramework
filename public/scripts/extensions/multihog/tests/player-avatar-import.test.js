import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const services = vi.hoisted(() => ({ create: vi.fn(), read: vi.fn(), apply: vi.fn(), assertEditor: vi.fn() }));
vi.mock('../../../multihog/visual-reference-editor.js', () => ({ createVisualReferenceEditor: services.create }));
vi.mock('../npc-library.js', () => ({ fetchSrcAsDataUrl: services.read }));
import { importPlayerAvatar } from '../../../multihog/player-avatar-import.js';

describe('native player avatar ownership', () => {
    let session;
    beforeEach(() => {
        vi.resetAllMocks();
        session = { chatId: 'original', assertCurrent: vi.fn() };
        services.create.mockReturnValue({ apply: services.apply, assertCurrent: services.assertEditor });
        services.read.mockResolvedValue('data:image/png;base64,AQID');
        services.apply.mockResolvedValue({ revision: 8, subjectId: 'player-uuid' });
    });

    it('captures explicit player identity before reading bytes and waits for acknowledgement', async () => {
        let finish;
        services.apply.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const pending = importPlayerAvatar('Card with space.png', session);
        await vi.waitFor(() => expect(services.apply).toHaveBeenCalled());
        expect(services.create).toHaveBeenCalledWith({ field: 'customPortraits', key: 'player', selector: { kind: 'player' } });
        expect(services.create.mock.invocationCallOrder[0]).toBeLessThan(services.read.mock.invocationCallOrder[0]);
        expect(services.read).toHaveBeenCalledWith('/characters/Card%20with%20space.png');
        expect(services.apply).toHaveBeenCalledWith('data:image/png;base64,AQID');
        let acknowledged = false;
        pending.then(() => { acknowledged = true; });
        await Promise.resolve();
        expect(acknowledged).toBe(false);
        finish({ revision: 8 });
        await expect(pending).resolves.toEqual({ revision: 8 });
        expect(session.assertCurrent).toHaveBeenCalledTimes(3);
    });

    it('does not resolve or write when a card has no avatar', async () => {
        for (const avatar of [undefined, '', 'none']) await expect(importPlayerAvatar(avatar, session)).resolves.toBeNull();
        expect(services.create).not.toHaveBeenCalled();
        expect(services.read).not.toHaveBeenCalled();
    });

    it('does not fall back to a native path after a failed image read', async () => {
        services.read.mockRejectedValue(new Error('Missing avatar'));
        await expect(importPlayerAvatar('missing.png', session)).rejects.toThrow('Missing avatar');
        expect(services.apply).not.toHaveBeenCalled();
    });

    it('refuses navigation or a concurrent visual change during the read', async () => {
        services.read.mockImplementationOnce(async () => {
            session.assertCurrent.mockImplementation(() => { throw new Error('Detached campaign'); });
            return 'data:image/png;base64,AQID';
        });
        await expect(importPlayerAvatar('card.png', session)).rejects.toThrow('Detached campaign');
        expect(services.apply).not.toHaveBeenCalled();
        session.assertCurrent.mockReset();
        services.assertEditor.mockImplementation(() => { throw new Error('Visual revision changed'); });
        await expect(importPlayerAvatar('card.png', session)).rejects.toThrow('Visual revision changed');
        expect(services.apply).not.toHaveBeenCalled();
    });

    it('surfaces a rejected owned write without claiming success', async () => {
        services.apply.mockRejectedValue(new Error('Revision conflict'));
        await expect(importPlayerAvatar('card.png', session)).rejects.toThrow('Revision conflict');
        expect(session.assertCurrent).toHaveBeenCalledTimes(2);
    });

    it('retires the Character Creator alias-map writer', () => {
        const source = readFileSync(new URL('../character-creator.js', import.meta.url), 'utf8');
        expect(source).toContain('await importPlayerAvatar(charCard.avatar, setup)');
        expect(source).not.toContain('customPortraits[');
        expect(source).not.toContain('commitCampaignValues({ customPortraits }');
        expect(source).not.toContain('portraitView');
    });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', async importOriginal => ({
    ...await importOriginal(),
    saveCampaignFields: write, getActiveDatabaseCampaignId: () => 'accepted-chat',
}));

import { persistDungeonRevealState, persistMapUpdaterDirectSettings } from '../src/state/chat-persistence.js';

describe('campaign feature write acknowledgements', () => {
    beforeEach(() => { write.mockReset(); });

    it('keeps the two live adapters limited to their explicit fields and accepted campaign identity', async () => {
        write.mockResolvedValue({ ok: true });
        await persistDungeonRevealState(); await persistMapUpdaterDirectSettings();
        expect(write.mock.calls).toEqual([
            ['dungeonMapRevealAll', { chatId: 'accepted-chat' }],
            [['mapUpdaterDirectPrompt', 'mapUpdaterDirectLookback', 'mapUpdaterDirectPromptOpen'], { chatId: 'accepted-chat' }],
        ]);
    });

    it.each([persistDungeonRevealState, persistMapUpdaterDirectSettings])('returns the actual pending write for %s', async save => {
        let acknowledge;
        const pending = new Promise(resolve => { acknowledge = resolve; });
        write.mockReturnValue(pending);
        const result = save();
        expect(result).toBe(pending);
        acknowledge();
        await result;
    });

    it.each([persistDungeonRevealState, persistMapUpdaterDirectSettings])('does not conceal an awaited failure for %s', async save => {
        const error = new Error('Database write rejected');
        write.mockRejectedValue(error);
        await expect(save()).rejects.toBe(error);
    });
});

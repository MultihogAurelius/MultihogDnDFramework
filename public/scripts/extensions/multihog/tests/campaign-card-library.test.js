import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: vi.fn() }));
vi.mock('../npc-library.js', () => ({ readNpcLibrary: vi.fn(), saveNpcToLibrary: vi.fn() }));
vi.mock('../portraits.js', () => ({
    lookupCustomPortraitSrc: vi.fn(),
    resolvePortraitSrcForPlayerCharacter: vi.fn(),
}));

import { saveCampaignNpcToLibrary } from '../../../multihog/campaign-card-library.js';
import { readNpcLibrary, saveNpcToLibrary } from '../npc-library.js';
import { lookupCustomPortraitSrc, resolvePortraitSrcForPlayerCharacter } from '../portraits.js';

describe('saving campaign cards to the library', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.stubGlobal('toastr', { success: vi.fn(), error: vi.fn() });
        readNpcLibrary.mockReturnValue([]);
        resolvePortraitSrcForPlayerCharacter.mockReturnValue('/player.png');
    });

    afterEach(() => vi.unstubAllGlobals());

    it('saves the NPC portrait using the campaign entry ID', async () => {
        lookupCustomPortraitSrc.mockReturnValue('/npc.png');
        await saveCampaignNpcToLibrary({ label: 'Sera', id: 42 });
        expect(lookupCustomPortraitSrc).toHaveBeenCalledWith(undefined, 'Sera', undefined, 42);
        expect(saveNpcToLibrary.mock.calls[0][0]).toMatchObject({ name: 'Sera', portraitSrc: '/npc.png' });
    });

    it('preserves the library portrait when overwriting with a portraitless NPC', async () => {
        readNpcLibrary.mockReturnValue([{ id: 'existing', name: 'Sera', portraitPath: '/library.png' }]);
        vi.stubGlobal('confirm', vi.fn(() => true));
        lookupCustomPortraitSrc.mockReturnValue('');
        await saveCampaignNpcToLibrary({ label: 'Sera', id: 42 });
        const [record, options] = saveNpcToLibrary.mock.calls[0];
        expect(record).not.toHaveProperty('portraitSrc');
        expect(options).toEqual({ overwriteId: 'existing' });
    });

    it('saves the player portrait for a player card', async () => {
        await saveCampaignNpcToLibrary({ name: 'Sera' }, { isPlayer: true });
        expect(saveNpcToLibrary.mock.calls[0][0]).toMatchObject({ name: 'Sera', portraitSrc: '/player.png' });
    });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    GAME_MASTER_CARD_NAME,
    buildGameMasterCharacterCreatePayload,
    findCharacterByName,
    normalizeCharacterName,
    resolveNarratorCardName,
} from '../src/ui/game-master-card-lib.js';
import { openGameMasterCampaign } from '../src/ui/game-master-card.js';

const host = vi.hoisted(() => ({ create: vi.fn(), list: vi.fn(), select: vi.fn() }));
vi.mock('../../../../script.js', () => ({ characters: [], createNarratorCampaign: host.create, getCharacters: host.list,
    getRequestHeaders: () => ({}), selectCharacterById: host.select }));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('Game Master card helper', () => {
    it('normalizes character names for lookup', () => {
        expect(normalizeCharacterName(' Game Master ')).toBe('game master');
        expect(normalizeCharacterName('')).toBe('');
    });

    it('finds an existing Game Master card case-insensitively', () => {
        const chars = [{ name: 'Hero' }, { name: 'game master', avatar: 'gm.png' }];
        expect(findCharacterByName(chars, GAME_MASTER_CARD_NAME)?.avatar).toBe('gm.png');
        expect(findCharacterByName(chars, 'Missing')).toBeNull();
    });

    it('builds an empty narrator payload named Game Master', () => {
        const payload = buildGameMasterCharacterCreatePayload();
        expect(payload.ch_name).toBe('Game Master');
        expect(payload.description).toBe('');
        expect(payload.first_mes).toBe('');
        expect(payload.personality).toBe('');
        expect(payload.scenario).toBe('');
        expect(payload.creator_notes).toBe('');
    });

    it('falls back to Game Master when the narrator name is blank', () => {
        expect(resolveNarratorCardName('')).toBe(GAME_MASTER_CARD_NAME);
        expect(resolveNarratorCardName('   ')).toBe(GAME_MASTER_CARD_NAME);
        expect(resolveNarratorCardName('Dungeon Master')).toBe('Dungeon Master');
    });
});
it.each([true, false])('opens a fresh chat using the Game Master card (card already exists: %s)', async exists => {
    const narrator = { name: 'Game Master', avatar: 'Game Master.png' };
    const fetch = vi.fn(async url => ({
        ok: true, json: async () => exists ? [narrator] : [], text: async () => narrator.avatar,
    }));
    vi.stubGlobal('fetch', fetch);
    host.create.mockResolvedValue({ chatId: 'new-campaign', name: 'Fantasy Campaign' });
    const { signal } = new AbortController();
    expect(await openGameMasterCampaign(signal, 'Fantasy Campaign')).toMatchObject({ chatId: 'new-campaign' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(exists ? ['/api/characters/all'] : ['/api/characters/all', '/api/characters/create']);
    expect(host.list).toHaveBeenCalledOnce();
    expect(host.create).toHaveBeenCalledWith(narrator.avatar, signal, 'Fantasy Campaign');
    expect(host.select).not.toHaveBeenCalled();
});

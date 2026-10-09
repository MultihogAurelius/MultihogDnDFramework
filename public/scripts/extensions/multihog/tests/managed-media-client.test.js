import fs from 'node:fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../memo-processor.js', () => ({ decodeHtml: value => value }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read, commitCampaignValues: services.commit }));
import { uploadPortraitDataUrl, purgeAllPortraitData } from '../portrait-storage.js';

describe('managed media and explicit reference cleanup', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.read.mockReturnValue({ scopeId: 'original', revision: 4 });
        services.commit.mockResolvedValue({ revision: 5 });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('imports bytes without chat/name filenames and requires an acknowledged database reference', async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ reference: '/api/multihog/images/media/hash' }) });
        vi.stubGlobal('fetch', fetch);
        expect(await uploadPortraitDataUrl('data:image/png;base64,AQID', 'chat', 'Sera')).toBe('/api/multihog/images/media/hash');
        const [url, request] = fetch.mock.calls[0];
        expect(url).toBe('/api/multihog/media/store');
        expect(JSON.parse(request.body)).toEqual({ dataUrl: 'data:image/png;base64,AQID', mutationId: expect.any(String) });
    });
    it('an import failure cannot claim success or populate the optional cache', async () => {
        const cache = new Map();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'Disk failure' }) }));
        await expect(uploadPortraitDataUrl('data:image/png;base64,AQID', 'chat', 'Sera', cache)).rejects.toThrow('Disk failure');
        expect(cache.size).toBe(0);
    });
    it('uses exact bytes rather than a sampled fingerprint for optional deduplication', async () => {
        const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ reference: 'acknowledged' }) });
        vi.stubGlobal('fetch', fetch);
        const cache = new Map();
        await uploadPortraitDataUrl('data:image/png;base64,AQID', 'chat', 'Sera', cache);
        await uploadPortraitDataUrl('data:image/png;base64,AQID', 'other', 'Other', cache);
        expect(fetch).toHaveBeenCalledTimes(1);
    });
    it('clears only the captured visual component and never deletes shared files', async () => {
        vi.stubGlobal('fetch', vi.fn());
        await purgeAllPortraitData();
        expect(services.commit).toHaveBeenCalledWith({ customPortraits: {}, customLocationImages: {} },
            { component: 'visual', chatId: 'original', expectedRevision: 4 });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('does not mutate the caller settings when clear fails', async () => {
        const settings = { customPortraits: { Sera: 'retained' }, customLocationImages: {} };
        services.commit.mockRejectedValueOnce(new Error('Conflict'));
        await expect(purgeAllPortraitData(settings)).rejects.toThrow('Conflict');
        expect(settings.customPortraits).toEqual({ Sera: 'retained' });
    });
    it('rendering and automatic generation cannot guess portrait renames or delete bytes', () => {
        const portraits = fs.readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        for (const symbol of ['reconcileMemoPortraitRenames', 'matchEntityRenames', 'salvageOrphanPortraitKeysForNames', '_lastMemoEntitySnapshot']) {
            expect(portraits).not.toContain(symbol);
            expect(index).not.toContain(symbol);
        }
        expect(portraits).not.toContain('deletePortraitFile');
        expect(portraits).toContain('expectedRevision: view.revision');
    });
});

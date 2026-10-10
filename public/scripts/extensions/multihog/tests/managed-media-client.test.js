import fs from 'node:fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../memo-processor.js', () => ({ decodeHtml: value => value }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read, commitCampaignValues: services.commit }));
vi.mock('../../../multihog/visual-reference-clear.js', () => ({ clearCampaignVisualReferences: services.commit }));
import { purgeAllPortraitData, lookupCustomPortraitSrc } from '../portrait-storage.js';

describe('managed media and explicit reference cleanup', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.read.mockReturnValue({ scopeId: 'original', revision: 4 });
        services.commit.mockResolvedValue({ revision: 5 });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('clears only the captured visual component and never deletes shared files', async () => {
        vi.stubGlobal('fetch', vi.fn());
        await purgeAllPortraitData();
        expect(services.commit).toHaveBeenCalledWith();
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
        expect(portraits).not.toContain('renamePortraitEntity');
        expect(portraits).not.toContain('commitCampaignValues');
        expect(portraits).toContain('capturePortraitReferenceEditor(entityName, selector).apply(src)');
    });
    it('explicit NPC identities select their own image even when labels collide', () => {
        const view = { customPortraits: { sera: 'wrong-label-image' }, visualReferencesByEntryId: {
            'NPC:1': { available: true, category: 'NPC', reference: 'first-image' },
            'NPC:2': { available: true, category: 'NPC', reference: 'second-image' },
            'NPC:3': { available: false, reference: 'unavailable-image' },
        } };
        expect(lookupCustomPortraitSrc(view, 'Sera', undefined, 'NPC:1')).toBe('first-image');
        expect(lookupCustomPortraitSrc(view, 'Sera', undefined, 'NPC:2')).toBe('second-image');
        expect(lookupCustomPortraitSrc(view, 'Sera', undefined, 'NPC:3')).toBe('');
        expect(lookupCustomPortraitSrc(view, 'Sera', undefined, 'NPC:4')).toBe('');
    });
    it('display aliases cannot borrow an image by guessing a filename-shaped label', () => {
        expect(lookupCustomPortraitSrc({ customPortraits: { 'Sera-Venn': 'other-image' } }, 'Sera Venn')).toBe('');
        expect(lookupCustomPortraitSrc({ customPortraits: { 'Sera Venn': 'own-image' } }, 'SERA VENN')).toBe('own-image');
    });
});

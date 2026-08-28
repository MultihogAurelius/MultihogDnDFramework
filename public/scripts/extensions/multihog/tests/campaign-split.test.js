import { describe, expect, it } from 'vitest';
import { mergeLiveProjectionIntoCampaign, preserveStoredImageMaps, shouldPreserveStoredImageMaps } from '../src/state/campaign-split.js';

const KEYS = ['currentMemo', 'customPortraits', 'customLocationImages'];

describe('campaign SQL projection split', () => {
    it('copies live portrait maps onto the campaign document', () => {
        const campaign = mergeLiveProjectionIntoCampaign({
            currentMemo: 'live memo',
            customPortraits: { Drazog: 'user/images/multihogframework_portraits/drazog.png' },
            customLocationImages: {},
        }, { currentMemo: 'stale', customPortraits: {} }, KEYS);

        expect(campaign.currentMemo).toBe('live memo');
        expect(campaign.customPortraits.Drazog).toBe('user/images/multihogframework_portraits/drazog.png');
    });

    it('does not let an empty live portrait map wipe stored links', () => {
        const campaign = mergeLiveProjectionIntoCampaign({
            customPortraits: {},
            customLocationImages: {},
        }, {
            customPortraits: { Drazog: 'keep.png' },
            customLocationImages: { Camp: 'camp.png' },
        }, KEYS);

        expect(campaign.customPortraits).toEqual({ Drazog: 'keep.png' });
        expect(campaign.customLocationImages).toEqual({ Camp: 'camp.png' });
    });

    it('restores last-saved maps when live and partition were both emptied', () => {
        const live = { customPortraits: {}, customLocationImages: {} };
        const emptied = mergeLiveProjectionIntoCampaign(live, { customPortraits: {}, customLocationImages: {} }, KEYS);
        expect(emptied.customPortraits).toEqual({});

        const restored = { ...emptied };
        const didRestore = preserveStoredImageMaps(restored, {
            customPortraits: { Drazog: 'keep.png' },
            customLocationImages: { Camp: 'camp.png' },
        });
        expect(didRestore).toBe(true);
        expect(restored.customPortraits).toEqual({ Drazog: 'keep.png' });
        expect(restored.customLocationImages).toEqual({ Camp: 'camp.png' });
    });

    it('does not restore maps after an explicit portrait mutation or purge', () => {
        expect(shouldPreserveStoredImageMaps({ mutationEpoch: 0, persistedEpoch: 0 })).toBe(true);
        expect(shouldPreserveStoredImageMaps({ mutationEpoch: 1, persistedEpoch: 0 })).toBe(false);
        expect(shouldPreserveStoredImageMaps({ checkpointReason: 'purge-portraits' })).toBe(false);
        expect(shouldPreserveStoredImageMaps({ checkpointReason: 'factory-reset' })).toBe(false);
        expect(shouldPreserveStoredImageMaps({ allowEmpty: true, mutationEpoch: 0, persistedEpoch: 0 })).toBe(false);
    });
});

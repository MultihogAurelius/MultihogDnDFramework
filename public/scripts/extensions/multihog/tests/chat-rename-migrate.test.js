import { describe, expect, it } from 'vitest';

import {
    partitionLooksEmpty,
    preserveCampaignPrefixAfterRename,
    stripChatFileExtension,
} from '../src/features/chat/chat-rename-migrate.js';

describe('SQLite campaign rename helpers', () => {
    it('normalizes transcript filenames', () => {
        expect(stripChatFileExtension('campaign.jsonl')).toBe('campaign');
    });

    it('pins a linked lore prefix to the renamed active campaign', () => {
        const settings = {
            routerCampaignPrefix: 'Old_Campaign',
            campaignBooks: ['Old_Campaign_NPCs'],
        };
        expect(preserveCampaignPrefixAfterRename(settings, 'old', 'new')).toBe(true);
        expect(settings.routerCampaignPrefixOverride).toBe('Old_Campaign');
        expect(settings.routerCampaignPrefixOverrideAnchorChatId).toBe('new');
    });

    it('retains the harmless legacy emptiness predicate without any migration authority', () => {
        expect(partitionLooksEmpty({})).toBe(true);
        expect(partitionLooksEmpty({ currentMemo: 'x' })).toBe(false);
    });
});

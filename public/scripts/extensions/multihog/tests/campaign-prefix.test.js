import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';

import { getEffectiveRouterCampaignPrefix, getSettings } from '../state-manager.js';
import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';

describe('getEffectiveRouterCampaignPrefix', () => {
    beforeEach(() => {
        const runtime = getRuntimeSettings();
        for (const key of Object.keys(runtime)) delete runtime[key];
        const base = SillyTavern.getContext();
        SillyTavern.getContext = () => ({
            ...base,
            chatId: 'Active Chat',
            getCurrentChatId: () => 'Active Chat',
        });
    });

    it('derives from chat id when no override is set', () => {
        getSettings();
        expect(getEffectiveRouterCampaignPrefix('My Campaign')).toBe('My_Campaign');
    });

    it('applies an anchored override only to the anchored chat', () => {
        const s = getSettings();
        s.routerCampaignPrefixOverride = 'EpicQuest';
        s.routerCampaignPrefixOverrideAnchorChatId = 'Chat A';

        expect(getEffectiveRouterCampaignPrefix('Chat A')).toBe('EpicQuest');
        expect(getEffectiveRouterCampaignPrefix('Chat B')).toBe('Chat_B');
    });

    it('ignores an unanchored override instead of inferring ownership from visible chat state', () => {
        const s = getSettings();
        s.routerCampaignPrefixOverride = 'SharedStack';
        s.routerCampaignPrefixOverrideAnchorChatId = '';

        expect(getEffectiveRouterCampaignPrefix('Active Chat')).toBe('Active_Chat');
        expect(getEffectiveRouterCampaignPrefix('Other Chat')).toBe('Other_Chat');
    });
});

describe('prefix override wiring', () => {
    it('Branch Campaign clones the authoritative database campaign', () => {
        const source = readFileSync(new URL('../src/features/chat/branch-campaign.js', import.meta.url), 'utf8');
        expect(source).toContain('await branchChat(index)');
        expect(source).toContain('message.message_id === throughMessageId');
        expect(source).toContain('independent SQLite campaign and lore scope');
        expect(source).not.toContain('cloneDatabaseCampaign');
        expect(source).not.toContain('saveDatabaseCampaignDocument');
        expect(source).not.toContain('chatStates');
    });

    it('settings UI no longer offers name-derived campaign ownership', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).not.toContain('routerCampaignPrefixOverrideAnchorChatId');
        expect(source).not.toContain('settings.routerCampaignPrefix = getEffectiveRouterCampaignPrefix(chatId)');
    });
});

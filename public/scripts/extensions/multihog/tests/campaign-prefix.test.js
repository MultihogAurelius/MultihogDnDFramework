import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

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

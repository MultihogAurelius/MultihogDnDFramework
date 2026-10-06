import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('database-owned campaign branching', () => {
    it('has no browser document cloning, legacy key remapping or seed timers', () => {
        const source = readFileSync(new URL('../src/features/chat/branch-campaign.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/cloneCampaignDocument|remapBookKeyed|pendingBranchSeeds|setTimeout/);
        expect(existsSync(new URL('../src/features/chat/branch-campaign-utils.js', import.meta.url))).toBe(false);
        expect(source).toContain('await flushAdventureCompanionForChat(sourceChatId)');
        expect(source).toContain('await flushStateSaves()');
        expect(source).toContain('createBranch(context.chat.length - 1, { sourceChatId })');
    });
    it('captures source identity and one boundary payload before asynchronous naming', () => {
        const source = readFileSync(new URL('../../../bookmarks.js', import.meta.url), 'utf8');
        const branch = source.slice(source.indexOf('export async function createBranch('), source.indexOf('export async function createNewBookmark('));
        expect(branch.indexOf('const sourceIdentity = getChatIdentity()')).toBeLessThan(branch.indexOf('await getExistingChatNames()'));
        expect(branch.indexOf('const branchMessagePayload = getBranchMessageSnapshot')).toBeLessThan(branch.indexOf('await getExistingChatNames()'));
        expect(branch).toContain('identity: sourceIdentity');
        expect(source).toContain('structuredClone(chat[mesId])');
        expect(source).not.toContain('structuredClone(chat.slice(');
    });
});

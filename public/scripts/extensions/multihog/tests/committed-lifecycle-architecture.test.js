import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('first-party committed lifecycle boundary', () => {
    it('uses the direct settings renderer for committed global refreshes', () => {
        const source = read('../index.js');
        expect(source).toContain("import { refreshSettingsView } from '../../multihog/settings-view.js'");
        expect(source).toContain('function startCommittedLifecycleFeed()');
        expect(source).toContain('if (result.globalChanged) refreshSettingsView()');
        expect(source).toContain('startCommittedLifecycleFeed();');
        expect(source).not.toMatch(/syncCommittedSettingsUi|runtimeState\.syncSettingsUi/);
    });
    it('does not subscribe Multihog to ambiguous extension chat/generation/prompt events', () => {
        const entry = read('../index.js');
        expect(entry.includes('eventSource.on(')).toBe(false);
        expect(entry.includes('event_types.')).toBe(false);
        expect(entry.includes('onChatRenamedMigrate')).toBe(false);
        expect(entry.includes('handleRelationshipSwipeChange')).toBe(false);
        expect(entry.includes('createLifecycleFeed(')).toBe(true);
        expect(entry.includes('summarizeLifecycleBatch(events, getActiveDatabaseCampaignId())')).toBe(true);
    });

    it('notifies the typed first-party session before preserving third-party events on every core open', () => {
        for (const path of ['../../../../script.js', '../../../group-chats.js']) {
            const source = read(path);
            const emits = [...source.matchAll(/await eventSource.emit\(event_types.CHAT_CHANGED/g)];
            expect(emits.length).toBeGreaterThan(0);
            for (const match of emits) {
                expect(source.slice(match.index - 150, match.index)).toMatch(
                    /await openChatView\((?:getChatIdentity\(\)|identity)\);\s*(?:if \(view\.aborted\) return;\s*)?$/,
                );
            }
        }
        const core = read('../../../../script.js');
        const open = core.slice(core.indexOf('export async function openChatView('), core.indexOf('async function submitThroughServerGeneration('));
        expect(open.indexOf('await notifyFirstPartyChatOpened(identity)')).toBeLessThan(open.indexOf('await generationSession.open()'));
        expect(open).toContain('!signal.aborted');
    });

    it('navigation and status snapshots do not save an entire campaign or guess that a job committed it', () => {
        const entry = read('../index.js');
        const open = entry.slice(entry.indexOf('export async function openCommittedChat('), entry.indexOf('function resetTrackerUi('));
        expect(open.includes('saveSettings(')).toBe(false);
        expect(open.includes('getContext(')).toBe(false);
        expect(open.includes('getActiveDatabaseCampaignId() !== resolvedId')).toBe(true);
        const status = read('../src/features/generation/server-run-sync.js');
        expect(status.includes('refreshCampaign')).toBe(false);
        expect(status.includes('onCampaignRefreshed')).toBe(false);
        const feed = read('../../../multihog/lifecycle-client.js');
        expect(/localStorage|indexedDB|sessionStorage/.test(feed)).toBe(false);
    });
});

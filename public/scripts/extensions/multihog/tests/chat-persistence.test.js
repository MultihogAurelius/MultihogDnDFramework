import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const accepted = vi.hoisted(() => ({ chatId: 'campaign-a' }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ getActiveDatabaseCampaignId: () => accepted.chatId, saveCampaignFields: vi.fn() }));

import { getActiveChatId } from '../src/state/chat-persistence.js';

describe('SQLite campaign persistence facade', () => {
    beforeEach(() => {
        globalThis.SillyTavern.getContext = () => ({
            chatId: 'campaign-a',
            getCurrentChatId: () => 'campaign-a',
        });
    });

    it('uses the active campaign id without retaining a generic campaign-save bridge', () => {
        accepted.chatId = 'campaign-a';
        expect(getActiveChatId()).toBe('campaign-a');
        const source = readFileSync(new URL('../src/state/chat-persistence.js', import.meta.url), 'utf8');
        expect(source).not.toContain('requestSettingsSave');
        expect(source).not.toContain('saveChatState');
        accepted.chatId = '';
        expect(getActiveChatId()).toBeNull(); // Host context still names campaign-a; it is not an authority.
        expect(source).not.toContain('runtimeState');
        expect(source).not.toContain('SillyTavern');
    });

    it('contains no browser recovery, winner selection, timestamps, or chatStates writes', () => {
        const source = readFileSync(new URL('../src/state/chat-persistence.js', import.meta.url), 'utf8');
        expect(source).not.toContain('localStorage');
        expect(source).not.toContain('indexedDB');
        expect(source).not.toContain('chatStates');
        expect(source).not.toContain('substance');
        expect(source).not.toContain('memoPersistedAt');
    });
});

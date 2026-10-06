import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getActiveChatId } from '../src/state/chat-persistence.js';
import { runtimeState } from '../src/app/runtime-state.js';

describe('SQLite campaign persistence facade', () => {
    beforeEach(() => {
        globalThis.SillyTavern.getContext = () => ({
            chatId: 'campaign-a',
            getCurrentChatId: () => 'campaign-a',
        });
    });

    it('uses the active campaign id without retaining a generic campaign-save bridge', () => {
        runtimeState.currentChatId = 'campaign-a';
        expect(getActiveChatId()).toBe('campaign-a');
        const source = readFileSync(new URL('../src/state/chat-persistence.js', import.meta.url), 'utf8');
        expect(source).not.toContain('requestSettingsSave');
        expect(source).not.toContain('saveChatState');
        runtimeState.currentChatId = null;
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

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getActiveChatId, saveChatState } from '../src/state/chat-persistence.js';
import { configureRuntimeActions } from '../src/app/runtime-bridge.js';
import { runtimeState } from '../src/app/runtime-state.js';

describe('SQLite campaign persistence facade', () => {
    beforeEach(() => {
        globalThis.SillyTavern.getContext = () => ({
            chatId: 'campaign-a',
            getCurrentChatId: () => 'campaign-a',
        });
    });

    it('uses the active campaign id and queues a database save without creating a partition', () => {
        const flush = vi.fn();
        const save = vi.fn();
        configureRuntimeActions({ saveSettings: save });
        runtimeState.flushRawMemoChanges = flush;
        expect(getActiveChatId()).toBe('campaign-a');
        saveChatState('campaign-a');
        expect(flush).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledOnce();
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

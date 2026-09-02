import { describe, expect, it } from 'vitest';

import { onChatRenamedMigrate } from '../src/features/chat/chat-rename-migrate.js';
import { runtimeState } from '../src/app/runtime-state.js';

describe('SQLite campaign rename helpers', () => {
    it('keeps the immutable chat id and performs no filename or campaign migration', () => {
        runtimeState.currentChatId = 'chat-uuid';
        expect(onChatRenamedMigrate({ chatId: 'chat-uuid', oldName: 'Old', newName: 'New' })).toBe(true);
        expect(runtimeState.currentChatId).toBe('chat-uuid');
    });
});

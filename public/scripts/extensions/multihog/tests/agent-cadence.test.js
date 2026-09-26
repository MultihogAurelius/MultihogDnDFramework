import { describe, expect, it } from 'vitest';
import { lorebookAgentTurnsUntilDue, mapUpdaterMessagesUntilDue } from '../src/features/generation/agent-cadence.js';

const user = { is_user: true };
const narrator = { is_user: false };

describe('agent cadence countdowns', () => {
    it('counts Lorebook Agent user turns since the server watermark', () => {
        const chat = [user, narrator, user, narrator];
        expect(lorebookAgentTurnsUntilDue(chat, { routerRunEvery: 2, routerLastRunChatLength: 4 })).toBe(2);
        expect(lorebookAgentTurnsUntilDue([...chat, user, narrator], { routerRunEvery: 2, routerLastRunChatLength: 4 })).toBe(1);
        expect(lorebookAgentTurnsUntilDue([...chat, user, narrator, user], { routerRunEvery: 2, routerLastRunChatLength: 4 })).toBe(0);
    });

    it('treats a watermark beyond the chat as a fresh count, like the server', () => {
        expect(lorebookAgentTurnsUntilDue([user, narrator], { routerRunEvery: 3, routerLastRunChatLength: 40 })).toBe(2);
    });

    it('counts Map Updater messages since its watermark and is due before the first run', () => {
        const chat = [user, narrator, user, narrator, user, narrator];
        expect(mapUpdaterMessagesUntilDue(chat, { mapUpdaterRunEvery: 4, mapUpdaterLastRunChatLength: 4 })).toBe(2);
        expect(mapUpdaterMessagesUntilDue(chat, { mapUpdaterRunEvery: 4, mapUpdaterLastRunChatLength: 0 })).toBe(0);
    });
});

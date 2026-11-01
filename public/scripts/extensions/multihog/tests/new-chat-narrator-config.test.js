import { describe, expect, it } from 'vitest';
import { CHAT_SETUP_KEYS } from '../src/state/chat-setup.js';
import {
    CAMPAIGN_STATE_KEYS,
} from '../src/state/sqlite-state-store.js';

describe('explicit global and campaign documents', () => {

    it('assigns every per-chat setup field to campaign authority', () => {
        for (const key of CHAT_SETUP_KEYS) expect(CAMPAIGN_STATE_KEYS).toContain(key);
    });

});

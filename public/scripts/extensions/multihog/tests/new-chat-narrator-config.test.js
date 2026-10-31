import { describe, expect, it } from 'vitest';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { CHAT_SETUP_KEYS } from '../src/state/chat-setup.js';
import {
    CAMPAIGN_STATE_KEYS,
    applyCampaignState,
} from '../src/state/sqlite-state-store.js';

describe('explicit global and campaign documents', () => {

    it('assigns every per-chat setup field to campaign authority', () => {
        for (const key of CHAT_SETUP_KEYS) expect(CAMPAIGN_STATE_KEYS).toContain(key);
    });

    it('loads a blank campaign from factory campaign defaults without disturbing global configuration', () => {
        const runtime = { ...buildDefaultSettings(), enabled: false, currentMemo: 'departing campaign' };

        applyCampaignState(runtime, null);

        expect(runtime.enabled).toBe(false);
        expect(runtime.currentMemo).toBe('');
        expect(runtime).not.toHaveProperty('memoHistory');
        expect(runtime).not.toHaveProperty('pcCharacterBlockSeeded');
    });
});

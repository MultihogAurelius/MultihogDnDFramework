import { describe, expect, it } from 'vitest';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { CHAT_SETUP_KEYS } from '../src/state/chat-setup.js';
import {
    BROWSER_UI_STATE_KEYS,
    CAMPAIGN_STATE_KEYS,
    LORE_SCOPE_STATE_KEYS,
    applyCampaignState,
    splitRuntimeState,
} from '../src/state/sqlite-state-store.js';

describe('explicit global and campaign documents', () => {
    it('keeps campaign setup out of global configuration without copying lore scope state', () => {
        const runtime = buildDefaultSettings();
        runtime.enabled = false;
        runtime.currentMemo = 'Campaign-only memo';
        runtime.setup = { inheritedFromAnotherChat: true };
        runtime.activeRouterKeys = ['NPC:104'];
        runtime.campaignBooks = ['Example'];

        const { global, campaign } = splitRuntimeState(runtime);

        expect(global.enabled).toBe(false);
        expect(global).not.toHaveProperty('currentMemo');
        expect(global).not.toHaveProperty('setup');
        expect(campaign.currentMemo).toBe('Campaign-only memo');
        expect(campaign.setup).toEqual({ inheritedFromAnotherChat: true });
        for (const key of LORE_SCOPE_STATE_KEYS) {
            expect(global).not.toHaveProperty(key);
            expect(campaign).not.toHaveProperty(key);
        }
    });

    it('keeps a factory-default global document comfortably below the size ceiling', () => {
        const { global, campaign } = splitRuntimeState(buildDefaultSettings());

        expect(JSON.stringify(global).length).toBeLessThan(150 * 1024);
        expect(global.customizedPaths).toEqual([]);
        expect(campaign).toEqual({});
        expect(JSON.stringify(campaign).length).toBeLessThan(1024);
        for (const key of CAMPAIGN_STATE_KEYS) expect(global).not.toHaveProperty(key);
        for (const key of BROWSER_UI_STATE_KEYS) expect(global).not.toHaveProperty(key);
    });

    it('never serializes browser-local panel state into either SQLite document', () => {
        const runtime = buildDefaultSettings();
        runtime.trackerCollapsed = true;
        runtime.agentTerminalTab = 'map_evolution';
        runtime.renderedViewActive = false;

        const { global, campaign } = splitRuntimeState(runtime);

        for (const key of BROWSER_UI_STATE_KEYS) {
            expect(global).not.toHaveProperty(key);
            expect(campaign).not.toHaveProperty(key);
        }
        expect(global.customizedPaths).not.toContain('trackerCollapsed');
        expect(global.customizedPaths).not.toContain('agentTerminalTab');
    });

    it('does not report prompt release metadata as a user customization', () => {
        const runtime = buildDefaultSettings();
        runtime.lastResetVersion = '5.0.0';
        runtime.lastSeenPromptDefaultsFingerprint = 'release';
        runtime.promptDefaultsRelease = {
            version: '5.0.0',
            fingerprint: 'release',
            categoryFingerprints: { tracker: 'abc' },
        };

        const { global } = splitRuntimeState(runtime);

        expect(global.promptDefaultsRelease).toEqual(runtime.promptDefaultsRelease);
        expect(global.customizedPaths).not.toContain('promptDefaultsRelease');
        expect(global.customizedPaths).not.toContain('lastResetVersion');
        expect(global.customizedPaths).not.toContain('lastSeenPromptDefaultsFingerprint');
    });

    it('keeps CYOA behavior in the campaign and appearance in global configuration', () => {
        const runtime = buildDefaultSettings();
        runtime.cyoaConfig = { ...runtime.cyoaConfig, enabled: !runtime.cyoaConfig.enabled };
        runtime.cyoaConfig.buttonColor = '#abcdef';

        const { global, campaign } = splitRuntimeState(runtime);

        expect(global.customizedPaths).not.toContain('cyoaConfig.enabled');
        expect(global.customizedPaths).toContain('cyoaVisualConfig.buttonColor');
        expect(global).not.toHaveProperty('cyoaConfig');
        expect(global.cyoaVisualConfig).toEqual({ buttonColor: '#abcdef' });
        expect(campaign.cyoaConfig.enabled).toBe(runtime.cyoaConfig.enabled);
        expect(campaign.cyoaConfig).not.toHaveProperty('buttonColor');
        expect(campaign.cyoaConfig).not.toHaveProperty('mechBgOpacity');

        const nextRuntime = buildDefaultSettings();
        applyCampaignState(nextRuntime, campaign, global.cyoaVisualConfig);
        expect(nextRuntime.cyoaConfig.enabled).toBe(runtime.cyoaConfig.enabled);
        expect(nextRuntime.cyoaConfig.buttonColor).toBe('#abcdef');
        applyCampaignState(nextRuntime, null, global.cyoaVisualConfig);
        expect(nextRuntime.cyoaConfig.buttonColor).toBe('#abcdef');
        expect(nextRuntime.cyoaConfig.enabled).toBeUndefined();
    });

    it('assigns every per-chat setup field to campaign authority', () => {
        for (const key of CHAT_SETUP_KEYS) expect(CAMPAIGN_STATE_KEYS).toContain(key);
    });

    it('does not create campaign state for a shared CYOA color alone', () => {
        const runtime = buildDefaultSettings();
        runtime.cyoaConfig.buttonColor = '#abcdef';
        const { global, campaign } = splitRuntimeState(runtime);
        expect(campaign).toEqual({});
        expect(global.cyoaVisualConfig).toEqual({ buttonColor: '#abcdef' });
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let activeChatId = 'alpha';
const persistence = vi.hoisted(() => ({ global: vi.fn(), campaign: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', async importOriginal => ({
    ...await importOriginal(), saveGlobalFields: persistence.global, saveCampaignFields: persistence.campaign,
}));

async function seedRuntimeSettings(value) {
    const { getRuntimeSettings } = await import('../src/state/sqlite-state-store.js');
    Object.assign(getRuntimeSettings(), value);
    return getRuntimeSettings();
}

beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    activeChatId = 'alpha';
    persistence.global.mockReset().mockResolvedValue(undefined);
    persistence.campaign.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('toastr', { error: vi.fn() });
    const settings = await seedRuntimeSettings({});
    delete settings.adventureCompanion;
    delete settings.adventureCompanionPreferences;
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings: {},
        chatId: activeChatId,
        getCurrentChatId: () => activeChatId,
        saveSettingsDebounced: () => {},
    });
});
afterEach(() => vi.unstubAllGlobals());

describe('Adventure Companion campaign state', () => {
    it('loads the active campaign transcript and bounds it independently', async () => {
        const settings = await seedRuntimeSettings({
            adventureCompanionPreferences: { lookback: 5, lookbackAll: true },
            adventureCompanion: { history: [{ role: 'user', content: 'Alpha-only conversation' }] },
        });

        const { runtimeState } = await import('../src/app/runtime-state.js');
        const companion = await import('../adventure-companion.js');

        runtimeState.currentChatId = 'alpha';
        expect(companion.getAdventureCompanionSnapshot()).toEqual({
            lookback: 5,
            lookbackAll: true,
            history: [{ role: 'user', content: 'Alpha-only conversation' }],
        });

        activeChatId = 'beta';
        runtimeState.currentChatId = 'beta';
        delete settings.adventureCompanion;
        companion.loadAdventureCompanionForChat('beta');

        expect(companion.getAdventureCompanionSnapshot()).toEqual({
            lookback: 5,
            lookbackAll: true,
            history: [],
        });
    });

    it('defaults lookbackAll to false for a fresh install', async () => {
        const companion = await import('../adventure-companion.js');
        expect(companion.getAdventureCompanionSnapshot()).toEqual({
            lookback: 5,
            lookbackAll: false,
            history: [],
        });
    });

    it('keeps global lookback preferences when applying a campaign transcript', async () => {
        await seedRuntimeSettings({
            adventureCompanionPreferences: { lookback: 5, lookbackAll: true },
            adventureCompanion: { history: [{ role: 'user', content: 'hi' }] },
        });

        const companion = await import('../adventure-companion.js');
        expect(companion.getAdventureCompanionSnapshot().lookbackAll).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'user', content: 'hi' },
        ]);

        companion.applyAdventureCompanionSnapshot({ lookback: 5, history: [{ role: 'user', content: 'hi' }] });
        expect(companion.getAdventureCompanionSnapshot().lookbackAll).toBe(true);
    });

    it('reads tutorial mode and transcript from SQLite-backed settings', async () => {
        await seedRuntimeSettings({
            adventureCompanionPreferences: { tutorialMode: true, lookback: 7, lookbackAll: false },
            adventureCompanion: { history: [{ role: 'user', content: 'How does RNG work?' }] },
        });

        const companion = await import('../adventure-companion.js');

        expect(companion.isTutorialModeEnabled()).toBe(true);
        expect(companion.getAdventureCompanionSnapshot()).toEqual({
            lookback: 7,
            lookbackAll: false,
            history: [{ role: 'user', content: 'How does RNG work?' }],
        });
    });
});

describe('Adventure Companion settings', () => {
    it('maps its dedicated connection without inheriting the State Tracker connection', async () => {
        const companion = await import('../adventure-companion.js');
        const requestSettings = companion.getAdventureCompanionRequestSettings({
            connectionSource: 'profile',
            connectionProfileId: 'state-profile',
            completionPresetId: 'state-preset',
            adventureCompanionConnectionSource: 'profile',
            adventureCompanionConnectionProfileId: 'companion-profile',
            adventureCompanionCompletionPresetId: 'companion-preset',
            adventureCompanionMaxTokens: 1234,
        });

        expect(requestSettings).toMatchObject({
            connectionSource: 'profile',
            connectionProfileId: 'companion-profile',
            completionPresetId: 'companion-preset',
            maxTokens: 1234,
        });
    });

    it('persists settings-drawer changes to the same preferences used by CHAT', async () => {
        const settings = await seedRuntimeSettings({});
        const companion = await import('../adventure-companion.js');
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            ok: true,
            text: async () => '# Multihog',
        });
        try {
            await companion.updateAdventureCompanionPreferences({
                tutorialMode: true,
                injectLore: true,
                injectMemo: true,
                injectMap: true,
                lookback: 17,
                lookbackAll: true,
            });

            expect(companion.getAdventureCompanionPreferences()).toEqual({
                tutorialMode: true,
                injectLore: true,
                injectMemo: true,
                injectMap: true,
                lookback: 17,
                lookbackAll: true,
            });
            expect(settings.adventureCompanionPreferences).toMatchObject({
                tutorialMode: true,
                injectLore: true,
                injectMemo: true,
                injectMap: true,
                lookback: 17,
                lookbackAll: true,
            });
            expect(localStorage.getItem('rpg_tracker_chat_prefs_v1')).toBeNull();
            expect(persistence.global).toHaveBeenCalledWith(['adventureCompanionPreferences']);
            expect(persistence.campaign).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('returns preference write failures and does not claim an acknowledgement', async () => {
        const companion = await import('../adventure-companion.js');
        persistence.global.mockRejectedValue(new Error('revision conflict'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const toast = vi.spyOn(toastr, 'error').mockImplementation(() => {});
        try {
            await expect(companion.updateAdventureCompanionPreferences({ injectMemo: true }))
                .rejects.toThrow('revision conflict');
            expect(toast).toHaveBeenCalledWith('Companion changes were not saved. Reload before continuing.', 'CHAT');
            expect(persistence.campaign).not.toHaveBeenCalled();
        } finally { error.mockRestore(); toast.mockRestore(); }
    });

    it('makes navigation wait for the explicit departing transcript write', async () => {
        const companion = await import('../adventure-companion.js');
        let acknowledge;
        persistence.campaign.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
        let completed = false;
        const flush = companion.flushAdventureCompanionForChat('alpha').then(() => { completed = true; });
        await Promise.resolve();
        expect(completed).toBe(false);
        expect(persistence.campaign).toHaveBeenCalledWith('adventureCompanion', { chatId: 'alpha' });
        expect(persistence.global).not.toHaveBeenCalled();
        acknowledge(); await flush;
        expect(completed).toBe(true);
        persistence.campaign.mockRejectedValue(new Error('departing write failed'));
        await expect(companion.flushAdventureCompanionForChat('alpha')).rejects.toThrow('departing write failed');
    });

    it('awaits transcript acknowledgement before model dispatch and clear rendering', async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
        const send = source.slice(source.indexOf('async function sendMessage()'), source.indexOf('async function clearChat()'));
        expect(send.indexOf('await savePrefs(_prefs);')).toBeLessThan(send.indexOf('await runCompanionAgentLoop'));
        expect(send).toContain('await readLookbackFromUi();');
        expect(send).toContain('try { await savePrefs(_prefs); } catch');
        const clear = source.slice(source.indexOf('async function clearChat()'), source.indexOf('export function bindAdventureCompanion(panel)'));
        expect(clear.indexOf('await savePrefs(_prefs);')).toBeLessThan(clear.indexOf('renderTranscript();'));
        expect(source).not.toContain('startupSeed');
    });

    it('wires current site map injection into CHAT and settings', async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
        expect(source).toContain("id=\"rt-chat-inject-map\"");
        expect(source).toContain('Inject current site map');
        expect(source).toContain('formatDungeonMapForPlayer');
        expect(source).toContain('stripDungeonMapSection');
        expect(source).toContain("await import('./router.js')");
        expect(source).toContain('loadActiveDungeonMapContext');
        expect(source).toContain('--- ACTIVE SITE MAP ---');
        expect(source).toContain("bindCheckbox('rpg_adventure_companion_inject_map', 'injectMap')");
    });
});

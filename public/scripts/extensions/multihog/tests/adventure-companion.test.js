import { beforeEach, describe, expect, it, vi } from 'vitest';

let activeChatId = 'alpha';

async function seedRuntimeSettings(value) {
    const { getRuntimeSettings } = await import('../src/state/sqlite-state-store.js');
    Object.assign(getRuntimeSettings(), value);
    return getRuntimeSettings();
}

beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    activeChatId = 'alpha';
    globalThis.SillyTavern.getContext = () => ({
        extensionSettings: {},
        chatId: activeChatId,
        getCurrentChatId: () => activeChatId,
        saveSettingsDebounced: () => {},
    });
});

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
            ollamaUrl: 'http://state-ollama',
            openaiModel: 'state-model',
            adventureCompanionConnectionSource: 'openai',
            adventureCompanionConnectionProfileId: 'companion-profile',
            adventureCompanionCompletionPresetId: 'companion-preset',
            adventureCompanionOllamaUrl: 'http://companion-ollama',
            adventureCompanionOllamaModel: 'companion-ollama-model',
            adventureCompanionOpenaiUrl: 'https://companion.example/v1',
            adventureCompanionOpenaiKey: 'companion-key',
            adventureCompanionOpenaiModel: 'companion-model',
            adventureCompanionMaxTokens: 1234,
        });

        expect(requestSettings).toMatchObject({
            connectionSource: 'openai',
            connectionProfileId: 'companion-profile',
            completionPresetId: 'companion-preset',
            ollamaUrl: 'http://companion-ollama',
            ollamaModel: 'companion-ollama-model',
            openaiUrl: 'https://companion.example/v1',
            openaiKey: 'companion-key',
            openaiModel: 'companion-model',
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
            companion.updateAdventureCompanionPreferences({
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
        } finally {
            fetchSpy.mockRestore();
        }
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

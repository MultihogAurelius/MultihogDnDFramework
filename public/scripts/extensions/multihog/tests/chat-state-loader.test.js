import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyAdventureCompanionSnapshot, loadAdventureCompanionForChat } from '../adventure-companion.js';
import { createChatStateLoader } from '../src/features/chat/chat-state-loader.js';
import { runtimeState } from '../src/app/runtime-state.js';

vi.mock('../adventure-companion.js', () => ({
    applyAdventureCompanionSnapshot: vi.fn(),
    loadAdventureCompanionForChat: vi.fn(),
}));

describe('chat state loader', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('returns a callable loader function', () => {
        expect(typeof createChatStateLoader({})).toBe('function');
    });

    it('re-probes the mapped site after a chat load even if Lorebook Agent is closed', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        expect(source).toContain('runtimeState.refreshImmersionView');
    });

    it('restores per-chat relationship maps when the partition has them', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        expect(source).toContain('s.npcRelationshipValues = JSON.parse(JSON.stringify(saved.npcRelationshipValues || {}))');
        expect(source).toContain('s.npcRelationshipLog = JSON.parse(JSON.stringify(saved.npcRelationshipLog || {}))');
        expect(source).toContain("hasOwnProperty.call(saved, 'npcRelationshipValues')");
        expect(source).toContain("hasOwnProperty.call(saved, 'npcRelationshipLog')");
    });

    it('restores Map Updater exit bookkeeping from the active chat partition', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        expect(source).toContain("s.mapUpdaterLastSiteRoot = saved.mapUpdaterLastSiteRoot || ''");
        expect(source).toContain("s.mapUpdaterPendingExitRoot = saved.mapUpdaterPendingExitRoot || ''");
    });

    it('keeps saved campaign configuration when setup linking is on and the campaign has no activation record', () => {
        const ui = {};
        for (const method of ['val', 'prop', 'toggle', 'css', 'find', 'show', 'hide', 'text']) {
            ui[method] = vi.fn(() => ui);
        }
        vi.stubGlobal('$', vi.fn(() => ui));
        vi.stubGlobal('document', { getElementById: vi.fn(() => null), dispatchEvent: vi.fn() });
        const settings = {
            enabled: true, chatSetupLinkEnabled: true, currentMemo: '',
            rngEnabled: true, diceFunctionTool: true, rngToolD20: true,
            syspromptSectionOrder: ['base:role', 'base:rng_system'],
            customFields: [{ tag: 'SANITY', label: 'Sanity', enabled: true, scope: 'chat' }],
            trackerModuleDatabase: [{ tag: 'SANITY', label: 'Sanity', scope: 'chat' }],
        };
        const load = createChatStateLoader({
            applyChatNpcRelMaxSettings: vi.fn(), applyChatTimeFormatSettings: vi.fn(),
            applyQuestSyncAndStripMemo: vi.fn(memo => memo),
            extractCurrentTimeStr: vi.fn(() => ''), formatInWorldTime: vi.fn(String),
            getSettings: () => settings, hydrateImmersionSceneArtPath: vi.fn(),
            isAgentPanelVisible: () => false, normalizeStockPromptOverrides: vi.fn(value => value),
            parseInWorldTime: vi.fn(() => null), refreshOrderList: vi.fn(),
            resetAutoGenerationTracking: vi.fn(), sanitizeRouterState: vi.fn(),
            scheduleAgentManifestRefresh: vi.fn(), scheduleAutoApply: vi.fn(), scheduleDeferred: vi.fn(),
            syncLocationImageDependentUi: vi.fn(), syncMemoView: vi.fn(), syncNpcPortraitDependentUi: vi.fn(),
        });
        runtimeState.syncSettingsUi = vi.fn();

        expect(load('chat-one')).toBe(true);
        expect(settings.diceFunctionTool).toBe(true);
        expect(settings.rngToolD20).toBe(true);
        expect(settings.syspromptSectionOrder).toEqual(['base:role', 'base:rng_system']);
        expect(settings.customFields.map(field => [field.tag, field.enabled])).toEqual([['SANITY', false]]);
    });

    it.each([true, false])('loads a campaign with Lorebook Agent enabled=%s without global book mutations', enabled => {
        const ui = {};
        for (const method of ['val', 'prop', 'toggle', 'css', 'find', 'show', 'hide', 'text']) {
            ui[method] = vi.fn(() => ui);
        }
        vi.stubGlobal('$', vi.fn(() => ui));
        const dispatchEvent = vi.fn();
        vi.stubGlobal('document', { getElementById: vi.fn(() => null), dispatchEvent });
        const settings = { enabled: true, routerEnabled: enabled, currentMemo: 'Campaign memo',
            activeRouterKeys: ['NPC:104'], activeWorldKeys: ['LOC:105'] };
        const deferred = [];
        const dependencies = {
            applyChatNpcRelMaxSettings: vi.fn(), applyChatTimeFormatSettings: vi.fn(),
            applyQuestSyncAndStripMemo: vi.fn(memo => memo),
            extractCurrentTimeStr: vi.fn(() => ''), formatInWorldTime: vi.fn(String),
            getSettings: () => settings, hydrateImmersionSceneArtPath: vi.fn(),
            isAgentPanelVisible: () => false, normalizeStockPromptOverrides: vi.fn(value => value),
            parseInWorldTime: vi.fn(() => null), refreshOrderList: vi.fn(),
            resetAutoGenerationTracking: vi.fn(), sanitizeRouterState: vi.fn(),
            scheduleAgentManifestRefresh: vi.fn(), scheduleAutoApply: vi.fn(),
            scheduleDeferred: task => deferred.push(task),
            syncLocationImageDependentUi: vi.fn(), syncMemoView: vi.fn(), syncNpcPortraitDependentUi: vi.fn(),
        };
        const load = createChatStateLoader(dependencies);
        expect(load('chat-one')).toBe(true);
        // Execute deferred work too: the original failure appeared only after load returned.
        expect(() => deferred.forEach(task => task())).not.toThrow();
        expect(deferred).toHaveLength(0);
        expect(settings.activeRouterKeys).toEqual(['NPC:104']);
        expect(settings.activeWorldKeys).toEqual(['LOC:105']);
        expect(dependencies.scheduleAgentManifestRefresh).toHaveBeenCalledOnce();
        expect(dependencies.syncMemoView).toHaveBeenCalledOnce();
        expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'rt_lore_history_changed' }));
        expect(loadAdventureCompanionForChat).toHaveBeenCalledWith('chat-one');
        expect(applyAdventureCompanionSnapshot).not.toHaveBeenCalled();
    });
});

vi.mock('../src/ui/panel/campaign-records-controller.js', () => ({ mountCampaignRecordsView: vi.fn(), refreshCampaignRecordsView: vi.fn(async () => {}) }));
vi.mock('../../../multihog/settings-view.js', () => ({ refreshSettingsView: vi.fn() }));
vi.mock('../../../multihog/skeleton-status-view.js', () => ({ updateSkeletonStatus: vi.fn() }));
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyAdventureCompanionSnapshot, loadAdventureCompanionForChat } from '../adventure-companion.js';
import { createChatStateLoader } from '../src/features/chat/chat-state-loader.js';
vi.mock('../../../multihog/native-schedule-controls.js', () => ({ refreshNativeScheduleControls: vi.fn() }));
const scene = vi.hoisted(() => ({ refresh: vi.fn(async () => {}), sync: vi.fn() }));
vi.mock('../src/ui/panel/panel-scene-view.js', () => ({ refreshImmersionView: scene.refresh, syncAgentImmersionUi: scene.sync }));

vi.mock('../adventure-companion.js', () => ({
    applyAdventureCompanionSnapshot: vi.fn(),
    loadAdventureCompanionForChat: vi.fn(),
}));
vi.mock('../../../multihog/schedule-status.js', () => ({ renderEvolutionScheduleStatus: vi.fn(), renderWorldScheduleStatus: vi.fn() }));

describe('chat state loader', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('returns a callable loader function', () => {
        expect(typeof createChatStateLoader({})).toBe('function');
    });
    it('does not reset UI or schedule work when the acknowledged campaign read fails', () => {
        const resetAutoGenerationTracking = vi.fn(), scheduleAutoApply = vi.fn();
        const load = createChatStateLoader({ readChatLoadState: () => { throw new Error('Campaign not loaded'); },
            resetAutoGenerationTracking, scheduleAutoApply });
        expect(() => load('chat-one')).toThrow('Campaign not loaded');
        expect(resetAutoGenerationTracking).not.toHaveBeenCalled();
        expect(scheduleAutoApply).not.toHaveBeenCalled();
    });

    it('re-probes the mapped site after a chat load even if Lorebook Agent is closed', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        expect(source).toContain('void refreshImmersionView().catch');
    });

    it('does not rebuild campaign projections or clone committed state into itself', () => {
        const source = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/const saved|JSON\.parse\(JSON\.stringify|s\.currentMemo\s*=|isPortraitMigrationLocked/);
    });

    it('does not mutate saved campaign configuration or hydrate setup on navigation', () => {
        const ui = {};
        for (const method of ['val', 'prop', 'toggle', 'css', 'find', 'show', 'hide', 'text']) {
            ui[method] = vi.fn(() => ui);
        }
        vi.stubGlobal('$', vi.fn(() => ui));
        vi.stubGlobal('document', { getElementById: vi.fn(() => null), dispatchEvent: vi.fn() });
        const settings = {
            enabled: true, currentMemo: '',
            rngEnabled: true, diceFunctionTool: true, rngToolD20: true,
            syspromptSectionOrder: ['base:role', 'base:rng_system'],
            customFields: [{ tag: 'SANITY', label: 'Sanity', enabled: true, scope: 'chat' }],
            trackerModuleDatabase: [{ tag: 'SANITY', label: 'Sanity', scope: 'chat' }],
        };
        const load = createChatStateLoader({
            syncTimeFormatSettingsUi: vi.fn(),
            applyQuestSyncAndStripMemo: vi.fn(memo => memo),
            extractCurrentTimeStr: vi.fn(() => ''), formatInWorldTime: vi.fn(String),
            readChatLoadState: () => settings,
            isAgentPanelVisible: () => false, normalizeStockPromptOverrides: vi.fn(value => value),
            parseInWorldTime: vi.fn(() => null), refreshOrderList: vi.fn(),
            resetAutoGenerationTracking: vi.fn(), sanitizeRouterState: vi.fn(),
            scheduleAgentManifestRefresh: vi.fn(), scheduleAutoApply: vi.fn(), scheduleDeferred: vi.fn(),
            syncLocationImageDependentUi: vi.fn(), syncMemoView: vi.fn(), syncNpcPortraitDependentUi: vi.fn(),
        });

        expect(load('chat-one')).toBe(true);
        expect(settings.diceFunctionTool).toBe(true);
        expect(settings.rngToolD20).toBe(true);
        expect(settings.syspromptSectionOrder).toEqual(['base:role', 'base:rng_system']);
        expect(settings.customFields.map(field => [field.tag, field.enabled])).toEqual([['SANITY', true]]);
    });

    it.each([true, false])('loads a campaign with Lorebook Agent enabled=%s without global book mutations', enabled => {
        const ui = {};
        for (const method of ['val', 'prop', 'toggle', 'css', 'find', 'show', 'hide', 'text']) {
            ui[method] = vi.fn(() => ui);
        }
        vi.stubGlobal('$', vi.fn(() => ui));
        const dispatchEvent = vi.fn();
        vi.stubGlobal('document', { getElementById: vi.fn(() => null), dispatchEvent });
        const settings = Object.freeze({ enabled: true, routerEnabled: enabled, currentMemo: 'Campaign memo',
            activeRouterKeys: ['NPC:104'], activeWorldKeys: ['LOC:105'],
            customPortraits: {}, customLocationImages: {}, npcRelationshipValues: { Sera: 7 },
            mapUpdaterPendingExitRoot: 'Old Wharf', quests: [] });
        const deferred = [];
        const dependencies = {
            syncTimeFormatSettingsUi: vi.fn(),
            applyQuestSyncAndStripMemo: vi.fn(memo => memo),
            extractCurrentTimeStr: vi.fn(() => ''), formatInWorldTime: vi.fn(String),
            readChatLoadState: () => settings,
            isAgentPanelVisible: () => false, normalizeStockPromptOverrides: vi.fn(value => value),
            parseInWorldTime: vi.fn(() => null), refreshOrderList: vi.fn(),
            resetAutoGenerationTracking: vi.fn(), sanitizeRouterState: vi.fn(),
            scheduleAgentManifestRefresh: vi.fn(), scheduleAutoApply: vi.fn(),
            renderRouter: vi.fn(),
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
        expect(settings.npcRelationshipValues).toEqual({ Sera: 7 });
        expect(settings.mapUpdaterPendingExitRoot).toBe('Old Wharf');
        expect(settings.currentMemo).toBe('Campaign memo');
        expect(dependencies.applyQuestSyncAndStripMemo).not.toHaveBeenCalled();
        expect(dependencies.scheduleAgentManifestRefresh).toHaveBeenCalledOnce();
        expect(dependencies.renderRouter).toHaveBeenCalledOnce();
        expect(dependencies.syncMemoView).toHaveBeenCalledOnce();
        expect(scene.refresh).toHaveBeenCalledOnce();
        expect(scene.sync).toHaveBeenCalledOnce();
        expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'rt_lore_history_changed' }));
        expect(loadAdventureCompanionForChat).toHaveBeenCalledWith('chat-one');
        expect(applyAdventureCompanionSnapshot).not.toHaveBeenCalled();
    });
});

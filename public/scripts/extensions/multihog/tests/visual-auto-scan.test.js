import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ settings: {}, chatId: '', entries: {}, resolve: vi.fn(), read: vi.fn() }));
vi.mock('../state-manager.js', () => ({ getSettings: () => services.settings, getActiveChatId: () => services.chatId }));
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: () => services.settings, readVisualChatId: () => services.chatId }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: services.chatId, revision: 1 }) }));
vi.mock('../../../multihog/visual-catalog.js', () => ({ captureVisualScan: () => () => {}, readScopedVisualCatalog: services.read }));
vi.mock('../../../multihog/visual-subject-client.js', () => ({ resolveImageSubjectContext: services.resolve }));
vi.mock('../renderer.js', () => ({ parseMemoBlocks: () => ({}) }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn(), refreshDatabaseCampaign: vi.fn(), saveGlobalFields: vi.fn(), commitCampaignValues: vi.fn() }));
vi.mock('../../../multihog/portrait-generation-client.js', () => ({ generateVisualPrompt: vi.fn() }));
vi.mock('../../../multihog/visual-reference-editor.js', () => ({ createVisualReferenceEditor: vi.fn() }));
vi.mock('../../../secrets.js', () => ({ SECRET_KEYS: {}, secret_state: {}, writeSecret: vi.fn() }));
import { checkAndTriggerAutoGenerations, forceCheckAutoGenerations, resetAutoGenerationTracking,
    triggerBackgroundLocationGeneration, isLocationImageGenerating } from '../portraits.js';

describe('automatic art scheduling from scoped catalog identities', () => {
    let sequence = 0;
    const npc = (id, label) => ({ id, label, selector: { kind: 'npc', entryId: id } });
    const location = (id, label) => ({ id, label, selector: { kind: 'location', entryId: id } });
    beforeEach(() => {
        vi.resetAllMocks();
        services.chatId = `scan-${++sequence}`;
        services.settings = { enablePortraits: true, portraitAutoGenerateNpcs: true, npcPortraits: true,
            portraitAutoGenerateLocations: true, locationImages: true, currentMemo: '', customPortraits: {}, customLocationImages: {} };
        services.entries = { NPC: [npc('NPC:1', 'Sera')], LOC: [location('LOC:2', 'City :: Ward')] };
        services.read.mockImplementation(async category => services.entries[category]);
        services.resolve.mockRejectedValue(new Error('Fixture prompt failure'));
        vi.stubGlobal('toastr', { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        resetAutoGenerationTracking();
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
    it('seeds existing IDs on reload, then schedules each new scoped subject once despite missing art or failure', async () => {
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).not.toHaveBeenCalled();
        services.entries.NPC.push(npc('NPC:3', 'Sera'));
        services.entries.LOC.push(location('LOC:4', 'City :: Ward'));
        await checkAndTriggerAutoGenerations(vi.fn());
        await Promise.resolve();
        expect(services.resolve.mock.calls.map(call => call[0])).toEqual([
            { kind: 'npc', entryId: 'NPC:3' }, { kind: 'location', entryId: 'LOC:4' },
        ]);
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).toHaveBeenCalledTimes(2);
        services.entries.NPC[1].label = 'Renamed Sera';
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).toHaveBeenCalledTimes(2);
    });
    it('explicit force schedules existing entries by ID without requiring their bodies', async () => {
        await forceCheckAutoGenerations(vi.fn());
        expect(services.resolve.mock.calls.map(call => call[0])).toEqual([
            { kind: 'npc', entryId: 'NPC:1' }, { kind: 'location', entryId: 'LOC:2' },
        ]);
    });
    it('a catalog failure never seeds an empty successful scan', async () => {
        services.read.mockRejectedValueOnce(new Error('Read failed'));
        await expect(checkAndTriggerAutoGenerations(vi.fn())).rejects.toThrow('Read failed');
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).not.toHaveBeenCalled();
    });
    it('shows ID-owned location work without exposing another campaign status', async () => {
        let fail;
        services.resolve.mockReturnValueOnce(new Promise((resolve, reject) => { fail = reject; }));
        const path = 'City :: Ward';
        triggerBackgroundLocationGeneration(path, vi.fn(), { selector: { kind: 'location', entryId: 'LOC:77' } });
        expect(isLocationImageGenerating(path)).toBe(true);
        // The same compact ID deduplicates even if its displayed label has changed.
        triggerBackgroundLocationGeneration('Renamed Ward', vi.fn(), { selector: { kind: 'location', entryId: 'LOC:77' } });
        expect(services.resolve).toHaveBeenCalledTimes(1);
        const original = services.chatId;
        services.chatId = 'other-campaign';
        expect(isLocationImageGenerating(path)).toBe(false);
        services.chatId = original;
        fail(new Error('Fixture interrupted job'));
        await Promise.resolve();
        await Promise.resolve();
        expect(isLocationImageGenerating(path)).toBe(false);
    });
});

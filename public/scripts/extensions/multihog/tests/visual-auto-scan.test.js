import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ settings: {}, chatId: '', revision: 1, entries: {}, blocks: {}, resolve: vi.fn(), read: vi.fn(), image: vi.fn(), refresh: vi.fn(), popup: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../popup.js', () => ({ callGenericPopup: services.popup, POPUP_TYPE: { CONFIRM: 2, CROP: 5 } }));
vi.mock('../state-manager.js', () => ({ getSettings: () => services.settings, getActiveChatId: () => services.chatId }));
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: () => services.settings, readVisualChatId: () => services.chatId }));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => ({ state: 'loaded', chatId: services.chatId, revision: services.revision }),
    getChatViewSignal: () => new AbortController().signal,
}));
vi.mock('../../../multihog/visual-catalog.js', () => ({ captureVisualScan: () => {
    const chatId = services.chatId;
    return () => {
        if (services.chatId !== chatId) throw Object.assign(new Error('Campaign changed'), { code: 'CAMPAIGN_CHANGED' });
    };
}, readScopedVisualCatalog: services.read }));
vi.mock('../../../multihog/visual-subject-client.js', () => ({ resolveImageSubjectContext: services.resolve }));
vi.mock('../renderer.js', () => ({ parseMemoBlocks: () => services.blocks }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn(), refreshDatabaseCampaign: services.refresh, commitCampaignValues: vi.fn() }));
vi.mock('../../../multihog/image-generation-client.js', () => ({ runImageGeneration: services.image }));
vi.mock('../../../multihog/portrait-generation-client.js', () => ({ generateVisualPrompt: vi.fn() }));
vi.mock('../../../multihog/visual-reference-editor.js', () => ({ createVisualReferenceEditor: vi.fn() }));
vi.mock('../../../multihog/visual-preferences.js', () => ({ createVisualPreferencesEditor: () => ({ value: { pollinationsModel: 'flux' }, commit: vi.fn() }) }));
vi.mock('../../../secrets.js', () => ({ SECRET_KEYS: { POLLINATIONS: 'pollinations' }, secret_state: { pollinations: true }, writeSecret: vi.fn() }));
import { checkAndTriggerAutoGenerations, forceCheckAutoGenerations, resetAutoGenerationTracking,
    beginAutoGenerationHold, endAutoGenerationHold, triggerBackgroundPortraitGeneration,
    triggerBackgroundLocationGeneration, isLocationImageGenerating, generatePortraitDirect, generateWithPollinations, showPortraitPromptPopup } from '../portraits.js';
import { generateVisualPrompt } from '../../../multihog/portrait-generation-client.js';

describe('automatic art scheduling from scoped catalog identities', () => {
    let sequence = 0;
    const npc = (id, label) => ({ id, label, selector: { kind: 'npc', entryId: id } });
    const location = (id, label) => ({ id, label, selector: { kind: 'location', entryId: id } });
    beforeEach(() => {
        services.revision = 1;
        vi.resetAllMocks();
        services.blocks = {};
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
    it.each([false, true])('preview approval=%s never assigns before consent and writes once only on Apply', async approved => {
        vi.useFakeTimers();
        const apply = vi.fn(async () => {}), refresh = vi.fn();
        vi.stubGlobal('document', { getElementById: () => null });
        services.popup.mockResolvedValue(approved);
        services.image.mockResolvedValue({ output: { reference: 'managed-preview' } });
        const context = { chatId: services.chatId, expectedChatRevision: 1, expectedVisualRevision: 5,
            target: { subjectId: 'original-subject', subjectChecksum: 'a'.repeat(64) }, source: 'pollinations', model: 'flux' };
        try {
            await generateWithPollinations('portrait', 'Sera', apply, refresh, context);
            expect(services.image).toHaveBeenCalledTimes(1);
            expect(services.image).toHaveBeenCalledWith(expect.objectContaining({ target: null }));
            expect(apply).toHaveBeenCalledTimes(approved ? 1 : 0);
            expect(refresh).toHaveBeenCalledTimes(approved ? 1 : 0);
            expect(services.refresh).not.toHaveBeenCalled();
            if (approved) expect(apply).toHaveBeenCalledWith('managed-preview');
            await vi.runOnlyPendingTimersAsync();
        } finally { vi.useRealTimers(); }
    });
    it('keys roster scheduling by UUID across rename and namesake replacement, separate from lore NPCs', async () => {
        const actorId = '11111111-1111-4111-8111-111111111111';
        const nextId = '22222222-2222-4222-8222-222222222222';
        Object.assign(services.settings, { currentMemo: 'roster', portraitAutoGenerateParty: true,
            memoActorBindings: { [actorId]: { label: 'Sera' } } });
        services.blocks = { PARTY: 'Sera: 10/12 HP' };
        await checkAndTriggerAutoGenerations(vi.fn());
        services.settings.memoActorBindings[actorId].label = 'Captain';
        services.blocks.PARTY = 'Captain: 10/12 HP';
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).not.toHaveBeenCalled();
        services.settings.memoActorBindings = { [nextId]: { label: 'Sera' } };
        services.blocks.PARTY = 'Sera: 10/12 HP';
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'actor', actorId: nextId });
        services.entries.NPC.push(npc('NPC:99', 'Sera'));
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'npc', entryId: 'NPC:99' });
    });
    it('keeps the location image type when previewing without assigning the inspected subject', async () => {
        services.image.mockResolvedValue({ output: { reference: 'managed-preview' } });
        const context = { chatId: services.chatId, expectedChatRevision: 1, expectedVisualRevision: 5,
            target: { subjectId: 'original-subject', subjectChecksum: 'a'.repeat(64) }, source: 'native', imageType: 'location' };
        await expect(generatePortraitDirect('Castle at dusk', 'Castle', { context, preview: true })).resolves.toBe('managed-preview');
        expect(services.image).toHaveBeenCalledWith(expect.objectContaining({ target: null, expectedVisualRevision: null, chatId: services.chatId, imageType: 'location' }));
        expect(services.refresh).not.toHaveBeenCalled();
        await generatePortraitDirect('Castle at dusk', 'Castle', { context });
        expect(services.image).toHaveBeenLastCalledWith(expect.objectContaining({ target: context.target, expectedVisualRevision: 5 }));
        expect(services.refresh).toHaveBeenCalledWith(services.chatId);
    });
    it('supports native image generation source without requiring a Pollinations key or showing Pollinations models', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('document', { getElementById: () => null });
        services.settings.portraitGeneratorSource = 'native';
        services.image.mockResolvedValue({ output: { reference: 'managed-native' } });
        const context = { chatId: services.chatId, expectedChatRevision: 1, expectedVisualRevision: 5,
            target: { subjectId: 'original-subject', subjectChecksum: 'a'.repeat(64) }, source: 'native', model: '' };
        try {
            await expect(generatePortraitDirect('portrait', 'Sera', { context })).resolves.toBe('managed-native');
            expect(services.image).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'native', target: context.target }));

            services.popup.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
            const apply = vi.fn(async () => {}), refresh = vi.fn();
            await showPortraitPromptPopup('portrait prompt', 'Sera', apply, refresh, context);
            expect(services.popup.mock.calls[0][3].okButton).toContain('Native');
            expect(services.popup.mock.calls[1][0]).not.toContain('rt-poll-model-');
            expect(services.popup.mock.calls[1][0]).toContain('native extension');
            expect(apply).toHaveBeenCalledWith('managed-native');
            await vi.runOnlyPendingTimersAsync();
        } finally { vi.useRealTimers(); }
    });
    it('seeds existing IDs on reload, then schedules each new scoped subject once despite missing art or failure', async () => {
        await checkAndTriggerAutoGenerations(vi.fn());
        expect(services.resolve).not.toHaveBeenCalled();
        services.entries.NPC.push(npc('NPC:3', 'Sera'));
        services.entries.LOC.push(location('LOC:4', 'City :: Ward'));
        await checkAndTriggerAutoGenerations(vi.fn());
        await vi.waitFor(() => expect(services.resolve).toHaveBeenCalledTimes(2));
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
        await vi.waitFor(() => expect(services.resolve).toHaveBeenCalledTimes(2));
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
        await Promise.resolve();
        expect(services.resolve).toHaveBeenCalledTimes(1);
        const original = services.chatId;
        services.chatId = 'other-campaign';
        expect(isLocationImageGenerating(path)).toBe(false);
        services.chatId = original;
        fail(new Error('Fixture interrupted job'));
        await vi.waitFor(() => expect(isLocationImageGenerating(path)).toBe(false));
    });
    it('inspects each background portrait or location after the previous image revision is refreshed', async () => {
        let revision = 0;
        let finishFirstRefresh;
        services.refresh.mockImplementationOnce(() => new Promise(resolve => {
            finishFirstRefresh = () => { revision++; resolve(); };
        })).mockImplementation(async () => { revision++; });
        services.resolve.mockImplementation(async selector => ({ chatId: services.chatId, expectedChatRevision: 1,
            expectedVisualRevision: revision, target: { subjectId: selector.entryId || selector.actorId, subjectChecksum: 'a'.repeat(64) },
            source: 'native', imageType: selector.kind === 'location' ? 'location' : 'portrait' }));
        generateVisualPrompt.mockResolvedValue('Artwork prompt');
        services.image.mockResolvedValue({ output: { reference: 'managed-artwork' } });
        const refresh = vi.fn();

        triggerBackgroundPortraitGeneration('Murloc Spear-Guards', refresh, { kind: 'actor', actorId: '11111111-1111-4111-8111-111111111111' });
        triggerBackgroundPortraitGeneration('Sera', refresh, npc('NPC:1', 'Sera').selector);
        triggerBackgroundLocationGeneration('City :: Ward', refresh, { selector: location('LOC:2', 'City :: Ward').selector });
        triggerBackgroundPortraitGeneration('Veyra', refresh, npc('NPC:3', 'Veyra').selector);

        await vi.waitFor(() => expect(services.refresh).toHaveBeenCalledOnce());
        expect(services.resolve).toHaveBeenCalledOnce();
        finishFirstRefresh();

        await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(4));
        expect(services.image.mock.calls.map(([context]) => context.expectedVisualRevision)).toEqual([0, 1, 2, 3]);
        expect(globalThis.toastr.error).not.toHaveBeenCalled();
    });
    it('defers automatic portrait scan during an onboarding hold until endAutoGenerationHold releases', async () => {
        await checkAndTriggerAutoGenerations(vi.fn());
        services.entries.NPC.push(npc('NPC:5', 'Veyra'));
        const deferredRefresh = vi.fn();
        beginAutoGenerationHold();
        await checkAndTriggerAutoGenerations(deferredRefresh);
        expect(services.resolve).not.toHaveBeenCalled();
        endAutoGenerationHold();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'npc', entryId: 'NPC:5' });
    });
    it('generates one player portrait with the selected Image Generation extension after a deferred first scan', async () => {
        const refresh = vi.fn();
        Object.assign(services.settings, { portraitAutoGeneratePlayer: true, portraitGeneratorSource: 'native' });
        const target = { subjectId: '11111111-1111-4111-8111-111111111111', subjectChecksum: 'a'.repeat(64) };
        services.resolve.mockResolvedValue({ chatId: services.chatId, expectedChatRevision: 1, expectedVisualRevision: 0,
            target, source: services.settings.portraitGeneratorSource, model: '' });
        generateVisualPrompt.mockResolvedValue('Sera, a warrior with dark hair');
        services.image.mockResolvedValue({ output: { reference: 'managed-portrait' } });

        beginAutoGenerationHold();
        services.settings.currentMemo = '[CHARACTER]\nCharacter Name: Sera\n[/CHARACTER]';
        await checkAndTriggerAutoGenerations(refresh);
        expect(services.resolve).not.toHaveBeenCalled();
        endAutoGenerationHold();

        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(services.resolve).toHaveBeenCalledExactlyOnceWith({ kind: 'player' });
        expect(services.image).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'native', target }));
        await checkAndTriggerAutoGenerations(refresh);
        expect(services.image).toHaveBeenCalledOnce();
    });
    it.each(['existing player', 'navigation', 'auto-generation off'])('does not queue a fresh portrait on hold release after %s', async scenario => {
        const refresh = vi.fn();
        const memo = '[CHARACTER]\nName: Sera\n[/CHARACTER]';
        services.settings.portraitAutoGeneratePlayer = scenario !== 'auto-generation off';
        if (scenario === 'existing player') services.settings.currentMemo = memo;
        beginAutoGenerationHold();
        if (scenario === 'navigation') services.chatId = 'different-campaign';
        services.settings.currentMemo = memo;
        endAutoGenerationHold(refresh);
        await checkAndTriggerAutoGenerations(refresh);
        expect(services.resolve).not.toHaveBeenCalled();
    });
    it('retries background portrait generation on REVISION_CONFLICT and succeeds with fresh subject context', async () => {
        vi.useFakeTimers();
        try {
            const refresh = vi.fn();
            const firstCtx = { chatId: services.chatId, expectedChatRevision: 1, expectedVisualRevision: 0, target: { subjectId: '11111111-1111-4111-8111-111111111111', subjectChecksum: 'a'.repeat(64) }, source: 'native', model: '' };
            const secondCtx = { ...firstCtx, expectedChatRevision: 3 };
            services.resolve.mockResolvedValueOnce(firstCtx).mockResolvedValueOnce(secondCtx);
            generateVisualPrompt
                .mockRejectedValueOnce(Object.assign(new Error('The portrait editor context changed.'), { code: 'REVISION_CONFLICT' }))
                .mockImplementationOnce(async () => {
                    services.revision = 4;
                    return 'Dwarf warrior portrait';
                });
            services.image.mockResolvedValue({ output: { reference: 'managed-portrait' } });

            triggerBackgroundPortraitGeneration('Zephyrus', refresh, { kind: 'player' });
            await vi.advanceTimersByTimeAsync(200);
            expect(services.resolve).toHaveBeenCalledTimes(2);
            expect(generateVisualPrompt).toHaveBeenCalledTimes(2);
            expect(services.image).toHaveBeenCalledWith(expect.objectContaining({
                expectedChatRevision: 4, expectedVisualRevision: 0, target: secondCtx.target, prompt: 'Dwarf warrior portrait',
            }));
            expect(globalThis.toastr.error).not.toHaveBeenCalled();
            expect(refresh).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });
});

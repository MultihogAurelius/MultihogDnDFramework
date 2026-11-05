import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ signal: {}, capture: vi.fn(), assert: vi.fn(), flush: vi.fn(), profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatViewSignal: () => services.signal }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: services.flush }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: services.capture, assertUtilityEditorContext: services.assert }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
import { generateGameSystemPreview } from '../../../multihog/game-system-generation-client.js';

describe('typed Wizard previews', () => {
    beforeEach(() => {
        vi.resetAllMocks(); services.signal = { aborted: false };
        services.capture.mockReturnValue({ chat: { chatId: 'original', revision: 3 }, globalView: { revision: 5, value: { gameSystemWizardConnectionProfileId: 'wizard-profile' } }, campaignView: { revision: 6 }, trackerView: { revision: 7 } });
        services.profile.mockResolvedValue({ id: 'durable-profile', revision: 8 });
        services.run.mockResolvedValue({ output: { gameSystem: { gmContent: 'Validated draft' } } });
    });
    it('sends a typed request using acknowledged owning revisions and Wizard connection settings', async () => {
        const intent = { kind: 'game-system', mode: 'draft', description: 'Fuel mechanic.' };
        expect(await generateGameSystemPreview(intent)).toEqual({ gmContent: 'Validated draft' });
        expect(services.flush).toHaveBeenCalledOnce();
        const request = services.run.mock.calls[0][0];
        expect(request).toMatchObject({ callerId: 'game-system-preview', scope: 'campaign', chatId: 'original', expectedChatRevision: 3,
            expectedGlobalRevision: 5, expectedCampaignRevision: 6, expectedTrackerRevision: 7, intent });
        expect(request).not.toHaveProperty('messages'); expect(request).not.toHaveProperty('policy');
        expect(services.profile.mock.calls[0][0].settings.connectionProfileId).toBe('wizard-profile');
    });
    it('uses global scope only when no campaign is loaded', async () => {
        services.capture.mockReturnValue({ chat: null, campaignView: null, globalView: { revision: 5, value: {} } });
        await generateGameSystemPreview({ kind: 'game-system', mode: 'section-create', description: 'Fuel.' });
        expect(services.run.mock.calls[0][0]).toMatchObject({ scope: 'global', expectedGlobalRevision: 5 });
        expect(services.run.mock.calls[0][0].chatId).toBeUndefined();
    });
    it('retains a supplied editor revision instead of silently capturing newer configuration', async () => {
        const captured = { chat: { chatId: 'original', revision: 3 }, globalView: { revision: 4, value: {} }, campaignView: { revision: 6 } };
        services.assert.mockImplementation(context => { if (context.globalView.revision === 4) throw new Error('Editor became stale'); });
        await expect(generateGameSystemPreview({}, { context: captured })).rejects.toThrow('Editor became stale');
        expect(services.profile).not.toHaveBeenCalled(); expect(services.run).not.toHaveBeenCalled();
    });
    it('rejects navigation during pending preference saves before dispatch', async () => {
        services.flush.mockImplementationOnce(async () => { services.signal.aborted = true; });
        await expect(generateGameSystemPreview({})).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.profile).not.toHaveBeenCalled(); expect(services.run).not.toHaveBeenCalled();
    });
    it('rejects late navigation or state changes rather than showing an applicable preview', async () => {
        services.run.mockImplementationOnce(async () => { services.signal.aborted = true; return { output: { gameSystem: {} } }; });
        await expect(generateGameSystemPreview({})).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        services.signal.aborted = false; services.assert.mockImplementationOnce(() => { throw new Error('Changed revision'); });
        await expect(generateGameSystemPreview({})).rejects.toThrow('Changed revision');
    });
    it('failed jobs and unvalidated raw content cannot become a preview', async () => {
        services.run.mockRejectedValueOnce(new Error('Incomplete provider stream'));
        await expect(generateGameSystemPreview({})).rejects.toThrow('Incomplete provider stream');
        services.run.mockResolvedValueOnce({ output: { content: 'Unvalidated raw content' } });
        await expect(generateGameSystemPreview({})).rejects.toThrow('validated Wizard preview');
    });
});

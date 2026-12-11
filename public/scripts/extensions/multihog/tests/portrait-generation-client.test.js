import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, context: {}, visual: {}, capture: vi.fn(), assert: vi.fn(), resolve: vi.fn(), profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.visual }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: services.capture, assertUtilityEditorContext: services.assert }));
vi.mock('../../../multihog/visual-subject-client.js', () => ({ resolveImageSubjectContext: services.resolve }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
import { generateVisualPrompt } from '../../../multihog/portrait-generation-client.js';

describe('typed portrait previews', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original', revision: 3 };
        services.signal = { aborted: false }; services.visual = { scopeId: 'original', revision: 4 };
        services.context = { chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 4, target: { subjectId: 'subject-uuid', subjectChecksum: 'checksum' } };
        services.capture.mockReturnValue({ chat: { chatId: 'original', revision: 3 }, globalView: { revision: 5, value: { portraitConnectionProfileId: 'configured-profile' } }, campaignView: { revision: 6 }, trackerView: { revision: 7 } });
        services.resolve.mockResolvedValue(services.context);
        services.profile.mockResolvedValue({ id: 'durable-profile', revision: 8 });
        services.run.mockResolvedValue({ output: { prompt: 'A captain in blue.' } });
    });
    afterEach(() => vi.restoreAllMocks());
    it.each(['character', 'npc', 'location'])('%s sends only immutable identity, mode and inspected revisions', async mode => {
        expect(await generateVisualPrompt(mode, 'Sera', services.context)).toBe('A captain in blue.');
        const request = services.run.mock.calls[0][0];
        expect(request).toMatchObject({ callerId: 'portrait-subject', purpose: 'Visual Prompt', scope: 'campaign', chatId: 'original',
            expectedChatRevision: 3, expectedVisualRevision: 4, expectedGlobalRevision: 5, expectedCampaignRevision: 6, expectedTrackerRevision: 7,
            profileId: 'durable-profile', expectedProfileRevision: 8,
            intent: { kind: 'visual-prompt', mode, subjectId: 'subject-uuid', subjectChecksum: 'checksum' } });
        expect(request).not.toHaveProperty('messages'); expect(request.intent).not.toHaveProperty('label');
        expect(services.resolve).not.toHaveBeenCalled();
        expect(services.profile.mock.calls[0][0].settings.connectionProfileId).toBe('configured-profile');
    });
    it('manual preview resolves a committed identity instead of accepting the visible body', async () => {
        await generateVisualPrompt('npc', 'Sera', { chatId: 'original', expectedChatRevision: 3, target: null });
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'npc', label: 'Sera' });
    });
    it('an old popup cannot generate using another campaign', async () => {
        await expect(generateVisualPrompt('npc', 'Sera', { ...services.context, chatId: 'other' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.profile).not.toHaveBeenCalled(); expect(services.run).not.toHaveBeenCalled();
    });
    it('navigation and component changes during generation cannot become an approval preview', async () => {
        services.run.mockImplementationOnce(async () => { services.signal.aborted = true; return { output: { prompt: 'Late output' } }; });
        await expect(generateVisualPrompt('npc', 'Sera', services.context)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        services.signal.aborted = false; services.visual.revision++;
        await expect(generateVisualPrompt('npc', 'Sera', services.context)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.run).toHaveBeenCalledTimes(1);
    });
    it('keeps a validated prompt when a story turn saves during generation', async () => {
        services.assert.mockImplementation(() => {
            if (services.identity.revision !== 3) throw new Error('The editor context changed.');
        });
        services.run.mockImplementationOnce(async () => {
            services.identity.revision++;
            return { output: { prompt: 'A captain in blue.' } };
        });
        await expect(generateVisualPrompt('npc', 'Sera', services.context)).resolves.toBe('A captain in blue.');
    });
    it('failed jobs and missing validated output never fall back to raw content', async () => {
        services.run.mockRejectedValueOnce(new Error('Output truncated'));
        await expect(generateVisualPrompt('npc', 'Sera', services.context)).rejects.toThrow('Output truncated');
        services.run.mockResolvedValueOnce({ output: { content: 'Unvalidated raw text' } });
        await expect(generateVisualPrompt('npc', 'Sera', services.context)).rejects.toThrow('validated image prompt');
    });
    it('no portrait prompt assembly or browser LLM dispatch remains', () => {
        const body = fs.readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        expect(body).not.toContain('sendStateRequest');
        for (const token of ['contextParts', 'getPortraitConnectionSettings', 'loadPresentCharactersForLocationPrompt', 'formatRecentNarratorOutputs']) expect(body).not.toContain(token);
    });
});

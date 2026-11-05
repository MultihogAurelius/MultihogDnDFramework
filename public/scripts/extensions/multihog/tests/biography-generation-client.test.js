import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ capture: vi.fn(), assert: vi.fn(), run: vi.fn(), profile: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ loadToken: 'loaded-token' }) }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../character-creation-connection.js', () => ({ getCharacterCreationConnectionSettings: value => value }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: services.capture, assertUtilityEditorContext: services.assert }));
import { generateCharacterBiography } from '../../../multihog/biography-generation-client.js';

describe('typed character biography client', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.capture.mockReturnValue({ chat: { chatId: 'campaign', revision: 9 }, globalView: { revision: 2, value: {} }, campaignView: { revision: 3 }, trackerView: { revision: 4 } });
        services.profile.mockResolvedValue({ id: 'profile', revision: 5 });
        services.run.mockResolvedValue({ output: { bio: 'Validated biography' } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'owner', checksum: 'checksum' }) }));
    });
    afterEach(() => vi.unstubAllGlobals());
    it('sends typed persona options and all inspected revisions, never a prompt or transcript', async () => {
        expect(await generateCharacterBiography({ kind: 'persona-biography', name: 'Sera', wordCount: '150', hints: 'Brave' })).toBe('Validated biography');
        expect(services.run).toHaveBeenCalledWith(expect.objectContaining({ callerId: 'character-creator-persona-bio', expectedGlobalRevision: 2, expectedCampaignRevision: 3, expectedTrackerRevision: 4,
            intent: { kind: 'persona-biography', name: 'Sera', wordCount: 150, hints: 'Brave', preferCharacterBlock: false } }));
        expect(services.run.mock.calls[0][0]).not.toHaveProperty('messages');
        expect(fetch).not.toHaveBeenCalled();
    });
    it('native import resolves the selected alias to an immutable inspected reference', async () => {
        await generateCharacterBiography({ kind: 'pc-import-minimal', externalKey: 'sera.png', wordCount: 'same' });
        expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ chatId: 'campaign', expectedRevision: 9, loadToken: 'loaded-token', externalKey: 'sera.png' });
        expect(services.run.mock.calls[0][0].intent).toEqual({ kind: 'pc-import-minimal', ownerId: 'owner', cardChecksum: 'checksum', wordCount: 'same' });
    });
    it('fails before dispatch for unknown kinds, failed references or changed editor context', async () => {
        await expect(generateCharacterBiography({ kind: 'other' })).rejects.toThrow('Unknown');
        expect(fetch).not.toHaveBeenCalled();
        fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Card changed' }) });
        await expect(generateCharacterBiography({ kind: 'pc-import-full', externalKey: 'sera', wordCount: 150 })).rejects.toThrow('Card changed');
        services.assert.mockImplementation(() => { throw new Error('Context changed'); });
        await expect(generateCharacterBiography({ kind: 'persona-biography', wordCount: 150 })).rejects.toThrow('Context changed');
        expect(services.run).not.toHaveBeenCalled();
    });
    it('never accepts an unvalidated or detached result', async () => {
        services.run.mockResolvedValueOnce({ output: { content: 'Raw provider text' } });
        await expect(generateCharacterBiography({ kind: 'persona-biography', wordCount: 150 })).rejects.toThrow('validated');
        services.assert.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('Context changed'); });
        await expect(generateCharacterBiography({ kind: 'persona-biography', wordCount: 150 })).rejects.toThrow('Context changed');
    });
});

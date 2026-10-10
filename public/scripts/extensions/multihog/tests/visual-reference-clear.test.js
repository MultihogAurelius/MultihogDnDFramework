import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, view: {}, clear: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.view, clearVisualReferenceValues: services.clear }));
import { clearCampaignVisualReferences } from '../../../multihog/visual-reference-clear.js';

describe('campaign-owned visual clear', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original', revision: 3 };
        services.signal = { aborted: false };
        services.view = { scopeId: 'original', revision: 6 };
        services.clear.mockResolvedValue({ revision: 7 });
    });
    it('sends only immutable campaign identity, inspected revisions and clear fields', async () => {
        await expect(clearCampaignVisualReferences()).resolves.toEqual({ revision: 7 });
        expect(services.clear).toHaveBeenCalledWith({ chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 6 },
            ['customPortraits', 'customLocationImages']);
    });
    it('cannot clear a failed load or the wrong component scope', async () => {
        services.identity.state = 'failed';
        await expect(clearCampaignVisualReferences()).rejects.toThrow('Load a campaign');
        services.identity.state = 'loaded';
        services.view.scopeId = 'other';
        await expect(clearCampaignVisualReferences()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.clear).not.toHaveBeenCalled();
    });
    it('navigation during acknowledgement cannot claim success in another campaign', async () => {
        services.clear.mockImplementationOnce(async () => { services.signal.aborted = true; return { revision: 7 }; });
        await expect(clearCampaignVisualReferences()).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.clear.mock.calls[0][0].chatId).toBe('original');
    });
    it('waits for acknowledgement and surfaces rejected clears', async () => {
        services.clear.mockRejectedValueOnce(new Error('Stale visual revision'));
        await expect(clearCampaignVisualReferences()).rejects.toThrow('Stale visual revision');
    });
});

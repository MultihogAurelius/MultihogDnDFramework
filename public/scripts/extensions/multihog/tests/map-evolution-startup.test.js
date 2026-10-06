import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    identity: { state: 'loading' },
    load: vi.fn(),
}));
vi.mock('../state-manager.js', () => ({ getSettings: () => ({}) }));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => mocks.identity,
    getChatViewSignal: () => new AbortController().signal,
}));
vi.mock('../router.js', () => ({ loadAllMappedSiteContexts: mocks.load }));
vi.mock('../../../chat-submission-service.js', () => ({ submitEvolutionTask: vi.fn(), stopEvolutionTask: vi.fn() }));
vi.mock('../src/state/section-enabled.js', () => ({ isLocationMappingEnabled: () => true }));

import { listMappedEvolutionSites, loadMappedEvolutionSite } from '../map-evolution.js';

describe('Evolution picker startup', () => {
    beforeEach(() => { mocks.load.mockReset(); mocks.identity = { state: 'loading' }; });

    it.each(['loading', 'failed', 'idle'])('does not query a lore scope while chat state is %s', async state => {
        mocks.identity = { state };
        expect(await listMappedEvolutionSites()).toEqual([]);
        expect(await loadMappedEvolutionSite('Old Ward')).toBeNull();
        expect(mocks.load).not.toHaveBeenCalled();
    });

    it('still surfaces real scoped read failures after loading', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        mocks.load.mockRejectedValue(new Error('Scope unavailable'));
        await expect(listMappedEvolutionSites()).rejects.toThrow('Scope unavailable');
        await expect(loadMappedEvolutionSite('Old Ward')).rejects.toThrow('Scope unavailable');
    });
});

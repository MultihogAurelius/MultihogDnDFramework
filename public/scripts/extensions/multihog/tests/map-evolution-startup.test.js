import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    identity: { state: 'loading' },
    load: vi.fn(),
    controller: new AbortController(),
}));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => ({ value: {} }) }));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => mocks.identity,
    getChatViewSignal: () => mocks.controller.signal,
}));
vi.mock('../router.js', () => ({ loadAllMappedSiteContexts: mocks.load }));
vi.mock('../../../chat-submission-service.js', () => ({ submitEvolutionTask: vi.fn(), stopEvolutionTask: vi.fn() }));
vi.mock('../src/state/section-enabled.js', () => ({ isLocationMappingEnabled: () => true }));

import { listMappedEvolutionSites, loadMappedEvolutionSite } from '../map-evolution.js';

describe('Evolution picker startup', () => {
    beforeEach(() => { mocks.load.mockReset(); mocks.identity = { state: 'loading' }; mocks.controller = new AbortController(); });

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

    it('does not publish a delayed map read after A to B to A navigation', async () => {
        mocks.identity = { state: 'loaded', chatId: 'A' };
        let release;
        mocks.load.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const pending = listMappedEvolutionSites();
        mocks.controller.abort();
        mocks.controller = new AbortController();
        release({ sites: [{ siteRoot: 'Old Ward', entryId: 'LOC:1', document: {} }] });
        expect(await pending).toEqual([]);
    });
});

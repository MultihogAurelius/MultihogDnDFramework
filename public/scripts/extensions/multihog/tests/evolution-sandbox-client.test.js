import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ commit: vi.fn(), evolve: vi.fn(),
    settings: { currentMemo: '[TIME]\n06:00 AM, Day 2\n[/TIME]', mapEvolutionIntervalHours: 8 } }));
vi.mock('../state-manager.js', () => ({ getSettings: () => mocks.settings, persistMapEvolutionState: vi.fn() }));
vi.mock('../src/app/runtime-state.js', () => ({ runtimeState: {} }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ saveMemoDocument: vi.fn(), commitEvolutionSandboxCommand: mocks.commit }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ chatId: 'A' }),
    getChatViewSignal: () => new AbortController().signal }));
vi.mock('../router.js', () => ({ isRouterRunning: () => false, loadAllMappedSiteContexts: vi.fn(),
    snapshotCampaignLocationsBook: async () => null, restoreCampaignLocationsBook: vi.fn() }));
vi.mock('../map-evolution.js', () => ({ isMapEvolutionRunning: () => false, listMappedEvolutionSites: vi.fn(),
    runMapEvolutionPass: mocks.evolve }));
vi.mock('../map-updater.js', () => ({ isMapUpdaterRunning: () => false }));

import { debugSimulateTicks } from '../map-evolution-debug.js';

describe('Testing Ground simulation acknowledgement', () => {
    beforeEach(() => { mocks.commit.mockReset(); mocks.evolve.mockReset(); });

    it('waits for the time write before Evolution and stops on the first failed pass', async () => {
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        mocks.commit.mockImplementation(async () => {
            entered(); await new Promise(resolve => { release = resolve; });
            return { ok: true, timeLabel: 'Day 2, 02:00 PM' };
        });
        mocks.evolve.mockResolvedValue({ ok: false, error: 'Required pass failed.' });
        const pending = debugSimulateTicks({ siteRoot: 'Old Ward', ticks: 3 });
        await started;
        expect(mocks.evolve).not.toHaveBeenCalled();
        release();
        expect(await pending).toMatchObject({ ok: false, failedTick: 1, error: 'Required pass failed.' });
        expect(mocks.commit).toHaveBeenCalledTimes(1);
        expect(mocks.evolve).toHaveBeenCalledTimes(1);
    });

    it('a rejected time commit never runs Evolution or reports simulation success', async () => {
        mocks.commit.mockRejectedValue(new Error('Revision conflict'));
        expect(await debugSimulateTicks({ siteRoot: 'Old Ward', ticks: 2 }))
            .toMatchObject({ ok: false, error: 'Revision conflict', results: [] });
        expect(mocks.evolve).not.toHaveBeenCalled();
    });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ commit: vi.fn(), evolve: vi.fn(),
    settings: { currentMemo: '[TIME]\n06:00 AM, Day 2\n[/TIME]', mapEvolutionIntervalHours: 8 } }));
vi.mock('../state-manager.js', () => ({ getSettings: () => mocks.settings, persistMapEvolutionState: vi.fn() }));
vi.mock('../src/app/runtime-state.js', () => ({ runtimeState: {} }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ commitEvolutionSandboxCommand: mocks.commit,
    loadEvolutionHistory: async () => [], changeEvolutionHistory: vi.fn(),
    readStateComponent: (_component, { fields }) => ({ value: Object.fromEntries(fields.map(field => [field, mocks.settings[field]])) }) }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ chatId: 'A' }),
    getChatViewSignal: () => new AbortController().signal }));
vi.mock('../router.js', () => ({ isRouterRunning: () => false, loadAllMappedSiteContexts: vi.fn(),
    }));
vi.mock('../map-evolution.js', () => ({ isMapEvolutionRunning: () => false, listMappedEvolutionSites: vi.fn(),
    runMapEvolutionPass: mocks.evolve }));
vi.mock('../map-updater.js', () => ({ isMapUpdaterRunning: () => false }));

import { debugSimulateTicks } from '../map-evolution-debug.js';

describe('Testing Ground simulation acknowledgement', () => {
    beforeEach(() => { mocks.commit.mockReset(); mocks.evolve.mockReset(); });

    it('queues time advancement with Evolution and stops on the first failed pass', async () => {
        mocks.evolve.mockResolvedValue({ ok: false, error: 'Required pass failed.' });
        const pending = debugSimulateTicks({ siteRoot: 'Old Ward', ticks: 3 });
        expect(await pending).toMatchObject({ ok: false, failedTick: 1, error: 'Required pass failed.' });
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.evolve).toHaveBeenCalledTimes(1);
        expect(mocks.evolve).toHaveBeenCalledWith(expect.objectContaining({ advanceMinutes: 480 }));
    });

    it('uses acknowledged server time for each completed tick without a separate clock write', async () => {
        mocks.evolve.mockResolvedValue({ ok: true, timeLabel: '02:00 PM, Day 2' });
        expect(await debugSimulateTicks({ siteRoot: 'Old Ward', ticks: 2 }))
            .toMatchObject({ ok: true, results: [{ timeLabel: '02:00 PM, Day 2' }, { timeLabel: '02:00 PM, Day 2' }] });
        expect(mocks.commit).not.toHaveBeenCalled();
        expect(mocks.evolve).toHaveBeenCalledTimes(2);
    });
});

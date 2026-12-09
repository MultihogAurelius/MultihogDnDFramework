import { describe, expect, it, vi } from 'vitest';
import { createServerRunSync } from '../src/features/generation/server-run-sync.js';

function setup() {
    const calls = { tracker: [], agent: [] };
    const deps = {
        getActiveChatId: vi.fn(() => 'chat-1'),
        setTrackerBusy: busy => calls.tracker.push(busy),
        setAgentBusy: busy => calls.agent.push(busy),
        refreshCampaign: vi.fn(),
    };
    return { apply: createServerRunSync(deps), deps, calls };
}
const run = (status, jobs, overrides = {}) => ({ id: 'run-1', chatId: 'chat-1', status, jobs, ...overrides });
const job = (kind, status) => ({ kind, status });

describe('server-owned run status', () => {
    it('keeps the agent busy while required cleanup runs or awaits retry', () => {
        const { apply, calls } = setup();
        apply(run('streaming', [job('lorebook-agent', 'succeeded'), job('lorebook-cleanup', 'running')], { updatedAt: 1 }));
        apply(run('streaming', [job('lorebook-cleanup', 'waiting_retry')], { updatedAt: 2 }));
        expect(calls.agent).toEqual([true]);
        apply(run('finalized', [job('lorebook-cleanup', 'succeeded')], { updatedAt: 3 }));
        expect(calls.agent).toEqual([true, false]);
    });

    it('tracks busy indicators, but never guesses a component commit from job success', () => {
        const { apply, deps, calls } = setup();
        apply(run('streaming', [job('state-tracker', 'running'), job('lorebook-agent', 'queued')]));
        apply(run('streaming', [job('state-tracker', 'succeeded'), job('lorebook-agent', 'waiting_retry')]));
        apply(run('finalized', [job('state-tracker', 'succeeded'), job('lorebook-agent', 'succeeded')]));
        expect(calls.tracker).toEqual([true, false]);
        expect(calls.agent).toEqual([true, false]);
        expect(deps.refreshCampaign).not.toHaveBeenCalled();
    });

    it('ignores a foreign run without clearing the active chat busy indicator', () => {
        const { apply, calls } = setup();
        apply(run('streaming', [job('state-tracker', 'running')]));
        apply(run('finalized', [], { id: 'foreign', chatId: 'chat-2' }));
        expect(calls.tracker).toEqual([true]);
    });

    it('a late terminal snapshot cannot clear activity belonging to a different run in the same chat', () => {
        const { apply, calls } = setup();
        apply(run('streaming', [job('state-tracker', 'running')], { id: 'new-run' }));
        apply(run('finalized', [], { id: 'old-run' }));
        expect(calls.tracker).toEqual([true]);
        apply(run('finalized', [], { id: 'new-run' }));
        expect(calls.tracker).toEqual([true, false]);
    });

    it('resets status on core navigation, even when the next status belongs to the old chat', () => {
        const { apply, deps, calls } = setup();
        apply(run('streaming', [job('state-tracker', 'running')]));
        deps.getActiveChatId.mockReturnValue('chat-2');
        apply(run('finalized', []));
        expect(calls.tracker).toEqual([true, false]);
        apply(run('streaming', [job('lorebook-agent', 'running')], { chatId: 'chat-2' }));
        apply.reset();
        expect(calls.agent).toEqual([true, false]);
    });

    it('ignores stale snapshots but accepts an explicitly retried failed run', () => {
        const { apply, calls } = setup();
        apply(run('barrier_failed', [], { updatedAt: 5 }));
        apply(run('streaming', [job('state-tracker', 'running')], { updatedAt: 4 }));
        expect(calls.tracker).toEqual([]);
        apply(run('streaming', [job('state-tracker', 'running')], { updatedAt: 6 }));
        expect(calls.tracker).toEqual([true]);
        apply(run('finalized', [], { updatedAt: 7 }));
        expect(calls.tracker).toEqual([true, false]);
    });

    it('reports job transitions once by immutable job ID and never reports another chat', () => {
        const onTrackerProgress = vi.fn();
        const apply = createServerRunSync({ getActiveChatId: () => 'chat-1', setTrackerBusy: () => {}, setAgentBusy: () => {}, onTrackerProgress });
        const jobs = [{ id: 'job-1', kind: 'state-tracker', status: 'running', attempts: 1 }];
        apply(run('streaming', jobs, { mode: 'manual', updatedAt: 1 }));
        apply(run('streaming', jobs, { mode: 'manual', updatedAt: 2 }));
        expect(onTrackerProgress).toHaveBeenCalledTimes(1);
        apply(run('finalized', [{ ...jobs[0], status: 'succeeded', output: { changed: true } }], { mode: 'manual', updatedAt: 3 }));
        expect(onTrackerProgress).toHaveBeenLastCalledWith('result', 'State Tracker committed an update.',
            { chatId: 'chat-1', generationId: 'run-1', jobId: 'job-1', variantId: null, serverOwned: true });
        apply(run('streaming', jobs, { chatId: 'chat-2', updatedAt: 4 }));
        expect(onTrackerProgress).toHaveBeenCalledTimes(2);
    });

    it('reports a new retry attempt even when its public status is still waiting_retry', () => {
        const onTrackerProgress = vi.fn();
        const apply = createServerRunSync({ getActiveChatId: () => 'chat-1', setTrackerBusy: () => {}, setAgentBusy: () => {}, onTrackerProgress });
        const retry = { id: 'job-1', kind: 'state-tracker', status: 'waiting_retry', attempts: 1 };
        apply(run('streaming', [retry], { updatedAt: 1 }));
        apply(run('streaming', [retry], { updatedAt: 2 }));
        expect(onTrackerProgress).toHaveBeenCalledTimes(1);
        apply(run('streaming', [{ ...retry, attempts: 2 }], { updatedAt: 3 }));
        expect(onTrackerProgress).toHaveBeenCalledTimes(2);
        expect(onTrackerProgress.mock.calls.every(([type]) => type === 'error')).toBe(true);
    });

    it('reports only actively running terminal tabs and clears them on finish or reset', () => {
        const tabs = [];
        const apply = createServerRunSync({
            getActiveChatId: () => 'chat-1',
            setTrackerBusy: () => {},
            setAgentBusy: () => {},
            setWorkingTabs: next => tabs.push(next),
        });
        apply(run('streaming', [
            { id: 'n1', kind: 'narrator', status: 'running', attempts: 1 },
            { id: 't1', kind: 'state-tracker', status: 'queued' },
            { id: 'u1', kind: 'map-updater', status: 'running' },
        ], {
            updatedAt: 1,
            activity: [{ sequence: 1, jobId: 'n1', attempt: 1, source: 'map-architect', stage: 'topology' }],
        }));
        expect(tabs).toEqual([['map_architect', 'map_updater']]);
        apply(run('streaming', [
            { id: 'n1', kind: 'narrator', status: 'running', attempts: 1 },
            { id: 't1', kind: 'state-tracker', status: 'running' },
            { id: 'u1', kind: 'map-updater', status: 'succeeded' },
        ], {
            updatedAt: 2,
            activity: [
                { sequence: 1, jobId: 'n1', attempt: 1, source: 'map-architect', stage: 'topology' },
                { sequence: 2, jobId: 'n1', attempt: 1, source: 'map-architect', stage: 'tool-finished' },
            ],
        }));
        expect(tabs).toEqual([['map_architect', 'map_updater'], ['state_tracker']]);
        apply.reset();
        expect(tabs).toEqual([['map_architect', 'map_updater'], ['state_tracker'], []]);
    });

    it('suppresses skipped automatic agent jobs without activity stages', () => {
        const onAgentProgress = vi.fn();
        const apply = createServerRunSync({
            getActiveChatId: () => 'chat-1',
            setTrackerBusy: () => {},
            setAgentBusy: () => {},
            onAgentProgress,
        });
        apply(run('finalized', [
            { id: 'evo-1', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'not_due' } },
            { id: 'evo-2', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'no_maps' } },
            { id: 'evo-3', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'baseline' } },
            { id: 'evo-4', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'disabled' } },
            { id: 'upd-1', kind: 'map-updater', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'not_due' } },
            { id: 'upd-2', kind: 'map-updater', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'no_active_map' } },
            { id: 'lore-1', kind: 'lorebook-agent', status: 'succeeded', attempts: 1, output: { skipped: 'not_due' } },
            { id: 'clean-1', kind: 'lorebook-cleanup', status: 'succeeded', attempts: 1, output: { skipped: 'cleanup_not_due' } },
        ], { updatedAt: 1 }));
        expect(onAgentProgress).not.toHaveBeenCalled();
    });

    it('reports real model no-ops, changed runs, staged skips, and manual skipped runs', () => {
        const onAgentProgress = vi.fn();
        const apply = createServerRunSync({
            getActiveChatId: () => 'chat-1',
            setTrackerBusy: () => {},
            setAgentBusy: () => {},
            onAgentProgress,
        });
        apply(run('finalized', [
            { id: 'evo-noop', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: false, sites: [{ siteRoot: 'Crypt', changed: false }] } },
            { id: 'upd-noop', kind: 'map-updater', status: 'succeeded', attempts: 1, output: { changed: false, noop: true, skipped: null } },
            { id: 'evo-chg', kind: 'map-evolution', status: 'succeeded', attempts: 1, output: { changed: true } },
            { id: 'upd-exit', kind: 'map-updater', status: 'succeeded', attempts: 1, output: { changed: false, skipped: 'no_active_map' } },
        ], {
            id: 'run-1',
            updatedAt: 1,
            activity: [{ sequence: 1, jobId: 'upd-exit', attempt: 1, source: 'map-updater', stage: 'updater-exit' }],
        }));
        apply(run('finalized', [
            { id: 'clean-man', kind: 'lorebook-cleanup', status: 'succeeded', attempts: 1, output: { skipped: 'no_cleanup_candidates' } },
        ], { id: 'run-2', mode: 'manual', updatedAt: 2 }));

        expect(onAgentProgress.mock.calls.map(([type, content, meta]) => [type, content, meta.source, meta.jobId])).toEqual([
            ['progress', 'Checking the site the party just left…', 'map_updater', 'upd-exit'],
            ['finish', 'Map Evolution finished with no changes.', 'map_evolution', 'evo-noop'],
            ['finish', 'Map Updater finished with no changes.', 'map_updater', 'upd-noop'],
            ['finish', 'Map Evolution saved changes.', 'map_evolution', 'evo-chg'],
            ['finish', 'Map Updater finished with no changes.', 'map_updater', 'upd-exit'],
            ['finish', 'Lorebook Cleanup finished with no changes.', 'lorebook_agent', 'clean-man'],
        ]);
    });

    it('retires an orphaned non-terminal run when a newer run arrives, even if already aborted', () => {
        const tabs = [];
        const { apply, calls } = (() => {
            const c = { tracker: [], agent: [] };
            return {
                calls: c,
                apply: createServerRunSync({
                    getActiveChatId: () => 'chat-1',
                    setTrackerBusy: busy => c.tracker.push(busy),
                    setAgentBusy: busy => c.agent.push(busy),
                    setWorkingTabs: next => tabs.push(next),
                }),
            };
        })();

        apply(run('streaming', [
            { id: 'upd-old', kind: 'map-updater', status: 'running', attempts: 1 },
        ], { id: 'old-run', createdAt: 100, updatedAt: 105 }));
        expect(calls.agent).toEqual([true]);
        expect(tabs.at(-1)).toEqual(['map_updater']);

        apply(run('aborted', [
            { id: 'nar-new', kind: 'narrator', status: 'cancelled', attempts: 1 },
        ], { id: 'new-run', createdAt: 200, updatedAt: 200 }));
        expect(calls.agent).toEqual([true, false]);
        expect(tabs.at(-1)).toEqual([]);
    });

    it('does not let a late finalized snapshot with an older createdAt clear a newer active run', () => {
        const { apply, calls } = setup();
        apply(run('streaming', [job('state-tracker', 'running')], { id: 'new-run', createdAt: 200, updatedAt: 200 }));
        apply(run('finalized', [], { id: 'old-run', createdAt: 100, updatedAt: 250 }));
        expect(calls.tracker).toEqual([true]);
        apply(run('finalized', [], { id: 'new-run', createdAt: 200, updatedAt: 260 }));
        expect(calls.tracker).toEqual([true, false]);
    });
});

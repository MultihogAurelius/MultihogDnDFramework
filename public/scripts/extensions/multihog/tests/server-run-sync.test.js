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
});

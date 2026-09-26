import { describe, expect, it, vi } from 'vitest';
import { createServerRunSync } from '../src/features/generation/server-run-sync.js';

function job(id, kind, status) {
    return { id, kind, status };
}

function run(status, jobs, overrides = {}) {
    return { id: 'run-1', chatId: 'chat-1', status, jobs, ...overrides };
}

function setup({ activeChatId = 'chat-1', refreshResult = { refreshed: true, components: ['tracker'] } } = {}) {
    const calls = { tracker: [], agent: [] };
    const deps = {
        getActiveChatId: vi.fn(() => activeChatId),
        refreshCampaign: vi.fn(async () => refreshResult),
        onCampaignRefreshed: vi.fn(),
        setTrackerBusy: busy => calls.tracker.push(busy),
        setAgentBusy: busy => calls.agent.push(busy),
        onRefreshError: vi.fn(),
    };
    return { apply: createServerRunSync(deps), deps, calls };
}

describe('server run sync', () => {
    it('shows tracker and agent activity while post-turn jobs run and clears it at the barrier', async () => {
        const { apply, calls } = setup();
        apply(run('streaming', [
            job('n', 'narrator', 'succeeded'),
            job('t', 'state-tracker', 'running'),
            job('l', 'lorebook-agent', 'queued'),
        ]));
        await apply(run('streaming', [
            job('n', 'narrator', 'succeeded'),
            job('t', 'state-tracker', 'succeeded'),
            job('l', 'lorebook-agent', 'waiting_retry'),
        ]));
        await apply(run('finalized', [
            job('n', 'narrator', 'succeeded'),
            job('t', 'state-tracker', 'succeeded'),
            job('l', 'lorebook-agent', 'succeeded'),
        ]));
        expect(calls.tracker).toEqual([true, false]);
        expect(calls.agent).toEqual([true, false]);
    });

    it('adopts campaign state as soon as the tracker job commits, before the run finalizes', async () => {
        const { apply, deps } = setup();
        await apply(run('streaming', [job('n', 'narrator', 'succeeded'), job('t', 'state-tracker', 'running')]));
        expect(deps.refreshCampaign).not.toHaveBeenCalled();
        await apply(run('streaming', [
            job('n', 'narrator', 'succeeded'),
            job('t', 'state-tracker', 'succeeded'),
            job('l', 'lorebook-agent', 'running'),
        ]));
        expect(deps.refreshCampaign).toHaveBeenCalledTimes(1);
        expect(deps.refreshCampaign).toHaveBeenCalledWith('chat-1');
        expect(deps.onCampaignRefreshed).toHaveBeenCalledWith({ refreshed: true, components: ['tracker'] });
    });

    it('refreshes once per newly succeeded job batch and once at the terminal snapshot', async () => {
        const { apply, deps } = setup();
        const jobs = [job('t', 'state-tracker', 'succeeded'), job('l', 'lorebook-agent', 'running')];
        await apply(run('streaming', jobs));
        await apply(run('streaming', jobs));
        await apply(run('finalized', [job('t', 'state-tracker', 'succeeded'), job('l', 'lorebook-agent', 'succeeded')]));
        await apply(run('finalized', [job('t', 'state-tracker', 'succeeded'), job('l', 'lorebook-agent', 'succeeded')]));
        expect(deps.refreshCampaign).toHaveBeenCalledTimes(2);
    });

    it('ignores runs that belong to another chat and clears stale busy indicators', async () => {
        const { apply, deps, calls } = setup();
        apply(run('streaming', [job('t', 'state-tracker', 'running')]));
        deps.getActiveChatId.mockReturnValue('chat-2');
        await apply(run('streaming', [job('t', 'state-tracker', 'succeeded')]));
        expect(deps.refreshCampaign).not.toHaveBeenCalled();
        expect(calls.tracker).toEqual([true, false]);
    });

    it('notifies the panels after a refresh with no changes so derived countdowns redraw', async () => {
        const { apply, deps } = setup({ refreshResult: { refreshed: false, components: [], loreScopeChanged: false } });
        await apply(run('finalized', [job('l', 'lorebook-agent', 'succeeded')]));
        expect(deps.onCampaignRefreshed).toHaveBeenCalledWith({ refreshed: false, components: [], loreScopeChanged: false });
    });

    it('does not apply a refresh that finished after the chat changed', async () => {
        const { apply, deps } = setup();
        deps.refreshCampaign.mockImplementation(async () => {
            deps.getActiveChatId.mockReturnValue('chat-2');
            return { refreshed: true, components: ['tracker'] };
        });
        await apply(run('finalized', [job('t', 'state-tracker', 'succeeded')]));
        expect(deps.onCampaignRefreshed).not.toHaveBeenCalled();
    });

    it('reports refresh failures without breaking later refreshes', async () => {
        const { apply, deps } = setup();
        deps.refreshCampaign.mockRejectedValueOnce(new Error('offline'));
        await apply(run('streaming', [job('t', 'state-tracker', 'succeeded')]));
        expect(deps.onRefreshError).toHaveBeenCalledWith(expect.objectContaining({ message: 'offline' }));
        await apply(run('finalized', [job('t', 'state-tracker', 'succeeded')]));
        expect(deps.onCampaignRefreshed).toHaveBeenCalledTimes(1);
    });
});

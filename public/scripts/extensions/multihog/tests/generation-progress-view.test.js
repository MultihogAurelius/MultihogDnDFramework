import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const fixture = vi.hoisted(() => ({ chatId: 'chat-a', lore: false, updater: false, evolution: false,
    tracker: vi.fn(), progress: vi.fn(), agentProgress: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ getActiveDatabaseCampaignId: () => fixture.chatId }));
vi.mock('../src/ui/panel/agent-terminal.js', () => ({ broadcastStateTrackerStep: fixture.progress, broadcastAgentStep: fixture.agentProgress }));
vi.mock('../../../chat-submission-service.js', () => ({ isLorebookTaskRunning: () => fixture.lore, isUpdaterTaskRunning: () => fixture.updater }));
vi.mock('../map-evolution.js', () => ({ isMapEvolutionRunning: () => fixture.evolution }));
vi.mock('../../../multihog/runtime-status.js', () => ({ setTrackerBusy: fixture.tracker }));
import { resetServerGenerationProgress, syncServerGenerationProgress, updateAgentStatusIndicator } from '../../../multihog/generation-progress-view.js';

let stop, play;
const run = (status, jobs, overrides = {}) => ({ id: 'run-a', chatId: 'chat-a', status, jobs, updatedAt: 1, ...overrides });
beforeEach(() => {
    stop = { style: {} }; play = { style: {} };
    vi.stubGlobal('document', { getElementById: id => id === 'rt-agent-stop-btn' ? stop : id === 'rt-agent-router-manual-run' ? play : null });
    fixture.chatId = 'chat-a'; fixture.lore = false; fixture.updater = false; fixture.evolution = false;
    resetServerGenerationProgress(); vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

it('shows automatic agent activity and offers a Stop button while server jobs run', () => {
    syncServerGenerationProgress(run('streaming', [{ id: 'tracker-a', kind: 'state-tracker', status: 'running' },
        { id: 'lore-a', kind: 'lorebook-cleanup', status: 'waiting_retry' }]));
    expect(fixture.tracker).toHaveBeenLastCalledWith(true);
    expect(fixture.progress).toHaveBeenCalledWith('thought', 'State Tracker: running.', expect.objectContaining({ chatId: 'chat-a', generationId: 'run-a', jobId: 'tracker-a' }));
    expect(stop.style.display).toBe('flex'); expect(play.style.opacity).toBe('0.3');
    updateAgentStatusIndicator(false); expect(stop.style.display).toBe('flex');
    syncServerGenerationProgress(run('finalized', [{ id: 'tracker-a', kind: 'state-tracker', status: 'succeeded', output: { changed: true } }], { updatedAt: 2 }));
    expect(fixture.progress).toHaveBeenLastCalledWith('result', 'State Tracker committed an update.', expect.any(Object));
    expect(fixture.tracker).toHaveBeenLastCalledWith(false);
    expect(stop.style.display).toBe('none'); expect(play.style.opacity).toBe('');
});
it('ignores other chats and stale run updates, and resets presentation on navigation', () => {
    const jobs = [{ id: 'map-a', kind: 'map-updater', status: 'running' }];
    syncServerGenerationProgress(run('streaming', jobs, { chatId: 'chat-b' }));
    expect(stop.style.display).toBeUndefined();
    syncServerGenerationProgress(run('streaming', jobs, { updatedAt: 10 }));
    syncServerGenerationProgress(run('finalized', [], { updatedAt: 9 }));
    expect(play.style.opacity).toBe('0.3');
    fixture.chatId = 'chat-b'; resetServerGenerationProgress();
    expect(play.style.opacity).toBe('');
    syncServerGenerationProgress(run('streaming', jobs, { updatedAt: 11 }));
    expect(play.style.opacity).toBe('');
    syncServerGenerationProgress(run('streaming', jobs, { chatId: 'chat-b', updatedAt: 12 }));
    expect(play.style.opacity).toBe('0.3');
});
it('routes tool phases and updater retry history to separate terminal tabs without duplicate lines', () => {
    const activity = [
        { sequence: 10, jobId: 'narrator', attempt: 1, source: 'map-architect', stage: 'topology' },
        { sequence: 11, jobId: 'narrator', attempt: 1, source: 'map-architect', stage: 'tool-finished' },
        { sequence: 12, jobId: 'updater', attempt: 1, source: 'map-updater', stage: 'revision-retry' },
        { sequence: 13, jobId: 'updater', attempt: 2, source: 'map-updater', stage: 'updater-review' },
    ];
    const snapshot = run('finalized', [{ id: 'updater', kind: 'map-updater', attempts: 2,
        status: 'succeeded', output: { changed: true } }], { activity });
    syncServerGenerationProgress(snapshot);
    syncServerGenerationProgress(snapshot);
    expect(fixture.agentProgress.mock.calls.map(([type, , metadata]) => [type, metadata.source])).toEqual([
        ['progress', 'map_architect'], ['finish', 'map_architect'], ['error', 'map_updater'],
        ['progress', 'map_updater'], ['finish', 'map_updater'],
    ]);
});
it.each(['lore', 'updater', 'evolution'])('includes the %s manual-task owner without a callback registration', owner => {
    fixture[owner] = true; updateAgentStatusIndicator();
    expect(stop.style.display).toBe('flex'); expect(play.style.opacity).toBe('0.3');
    fixture[owner] = false; updateAgentStatusIndicator();
    expect(stop.style.display).toBe('none');
});
it('exposes presentation services through imports, with no shared runtime callback or state writer', () => {
    const source = readFileSync(new URL('../../../multihog/generation-progress-view.js', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('../../../multihog/runtime.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/runtimeState|configureRuntimeActions|getRuntimeActions|localStorage|commitComponent/);
    expect(runtime).toContain('import(\'./generation-progress-view.js\')');
    expect(runtime).not.toContain('runtime-state.js');
});

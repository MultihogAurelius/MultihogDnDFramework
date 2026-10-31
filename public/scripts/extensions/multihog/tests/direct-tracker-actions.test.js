import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const submit = vi.hoisted(() => vi.fn());
vi.mock('../../../chat-submission-service.js', () => ({ submitTrackerTask: submit }));
import { sendDirectPrompt } from '../../../multihog/tracker-actions.js';

afterEach(() => { vi.unstubAllGlobals(); submit.mockReset(); });
function notifications() {
    const toast = { success: vi.fn(), info: vi.fn(), error: vi.fn() };
    vi.stubGlobal('toastr', toast);
    return toast;
}

it('forwards only explicit direct intent and waits for the durable task result before reporting success', async () => {
    const toast = notifications();
    let finish;
    submit.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const connection = { profileId: 'profile-uuid' };
    const pending = sendDirectPrompt('Correct the quest', { systemPromptMode: 'modules_only', connectionSettings: connection });
    expect(submit).toHaveBeenCalledWith({ mode: 'direct', instruction: 'Correct the quest', systemPromptMode: 'modules_only' }, connection, undefined);
    expect(toast.success).not.toHaveBeenCalled(); expect(toast.info).not.toHaveBeenCalled();
    finish({ status: 'finalized', changed: true, runId: 'run-uuid' });
    expect(await pending).toMatchObject({ success: true, changed: true, runId: 'run-uuid' });
    expect(toast.success).toHaveBeenCalledWith('State Tracker updated.', 'State Tracker');
});

it('distinguishes unchanged, cancelled, failed and detached outcomes', async () => {
    const toast = notifications();
    submit.mockResolvedValueOnce({ status: 'finalized', changed: false });
    await sendDirectPrompt('Inspect');
    expect(toast.info).toHaveBeenCalledWith('State Tracker made no changes.', 'State Tracker');
    submit.mockResolvedValueOnce({ status: 'aborted' });
    expect(await sendDirectPrompt('Inspect')).toMatchObject({ success: false, status: 'cancelled' });
    expect(toast.error).toHaveBeenCalledTimes(1);
    submit.mockRejectedValueOnce(Object.assign(new Error('Revision conflict'), { code: 'REVISION_CONFLICT' }));
    expect(await sendDirectPrompt('Inspect')).toMatchObject({ success: false, code: 'REVISION_CONFLICT' });
    expect(toast.error).toHaveBeenLastCalledWith('Revision conflict', 'State Tracker');
    submit.mockResolvedValueOnce({ detached: true, chatId: 'original-chat' });
    expect(await sendDirectPrompt('Inspect')).toMatchObject({ status: 'detached', chatId: 'original-chat' });
    expect(toast.error).toHaveBeenCalledTimes(2);
});

it('keeps Tracker submission and Lorebook busy state outside the entrypoint action bridge', () => {
    const bridge = readFileSync(new URL('../src/app/runtime-bridge.js', import.meta.url), 'utf8');
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
    expect(bridge).not.toMatch(/sendDirectPrompt|isRouterRunning/);
    expect(entry).not.toContain('sendDirectPrompt');
    expect(panel).toContain("import { runManualTracker, sendDirectPrompt } from '../../../../../multihog/tracker-actions.js'");
    expect(panel).toContain("import { isLorebookTaskRunning as isRouterRunning } from '../../../../../chat-submission-service.js'");
});

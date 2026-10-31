import { describe, expect, jest, test } from '@jest/globals';
import { createTrackerTaskController } from '../public/scripts/multihog/tracker-task-controller.js';
import { createManualTaskController } from '../public/scripts/multihog/manual-task-controller.js';
import { registerTrackerTaskController, submitTrackerTask, registerLorebookTaskController, submitLorebookTask,
    stopLorebookTask, isLorebookTaskRunning } from '../public/scripts/chat-submission-service.js';
import { runManualTracker } from '../public/scripts/multihog/tracker-actions.js';

function fixture() {
    let identity = { chatId: 'A', state: 'loaded', revision: 3, loadToken: 'signed' };
    let navigation = new AbortController();
    const deps = { session: { submitTracker: jest.fn(async () => ({ status: 'finalized', changed: true, chatId: 'A' })), act: jest.fn() },
        flush: jest.fn(async () => {}), readConnection: jest.fn(async () => ({ connectionSource: 'profile', connectionProfileId: 'tracker' })),
        resolveProfile: jest.fn(async () => ({ id: 'tracker', revision: 4 })), refresh: jest.fn(async () => {}),
        getIdentity: () => identity, getViewSignal: () => navigation.signal };
    return { deps, controller: createTrackerTaskController(deps),
        navigate(chatId) { navigation.abort(); navigation = new AbortController(); identity = { ...identity, chatId }; },
        failLoad() { identity = { ...identity, state: 'failed', loadToken: null }; } };
}

describe('manual Tracker controller', () => {
    test('an explicit library follow-up target cannot become the currently visible different chat', async () => {
        const f = fixture();
        await expect(f.controller.submit({ targetChatId: 'B', options: { mode: 'library-player' } })).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.deps.flush).not.toHaveBeenCalled(); expect(f.deps.session.submitTracker).not.toHaveBeenCalled();
        const dispose = registerTrackerTaskController(f.controller);
        try {
            const result = await runManualTracker({ mode: 'library-player' }, undefined, { chatId: 'B' });
            expect(result).toMatchObject({ success: false, code: 'CHAT_CHANGED' });
            expect(f.deps.session.submitTracker).not.toHaveBeenCalled();
        } finally { dispose(); }
    });
    test('an in-place identity change during profile resolution cannot redirect a manual task', async () => {
        const f = fixture(), identity = { chatId: 'A', state: 'loaded', revision: 3, loadToken: 'signed' };
        f.deps.getIdentity = () => identity;
        f.deps.resolveProfile.mockImplementation(async () => { identity.chatId = 'B'; return { id: 'tracker', revision: 4 }; });
        const controller = createTrackerTaskController(f.deps);
        expect(await controller.submit()).toEqual({ detached: true, chatId: 'A' });
        expect(f.deps.session.submitTracker).not.toHaveBeenCalled();
    });
    test.each([['Map Evolution', 'map-evolution'], ['Lorebook Agent', 'lorebook-agent'], ['Map Updater', 'map-updater']])
    ('%s controller captures intent, refuses navigation and stops only its own task', async (label, kind) => {
        const f = fixture();
        const submitTask = jest.fn(async () => ({ status: 'finalized', chatId: 'A' }));
        const controller = createManualTaskController({ ...f.deps, submitTask,
            kind, label });
        const options = { siteIds: ['LOC:1'], instruction: 'Original' };
        f.deps.flush.mockImplementation(async () => { options.siteIds.push('LOC:2'); });
        await controller.submit({ options });
        expect(submitTask).toHaveBeenCalledWith({ options: { siteIds: ['LOC:1'], instruction: 'Original' },
            profileId: 'tracker', expectedProfileRevision: 4 });
        expect(f.deps.refresh).toHaveBeenCalledWith('A');
        f.deps.session.run = { mode: 'manual', agentKind: 'state-tracker' };
        expect(await controller.stop()).toBe(false);
        expect(f.deps.session.act).not.toHaveBeenCalled();
        f.deps.session.run = { mode: 'manual', agentKind: kind };
        await controller.stop();
        expect(f.deps.session.act).toHaveBeenCalledWith('stop');
        f.deps.resolveProfile.mockImplementation(async () => { f.navigate('B'); return { id: 'evolution', revision: 1 }; });
        expect(await controller.submit({ options: {} })).toEqual({ detached: true, chatId: 'A' });
        expect(submitTask).toHaveBeenCalledTimes(1);
    });

    test('Lorebook direct service clones only intent, exposes readiness and unregisters without disturbing a newer owner', async () => {
        const submit = jest.fn(async () => ({ status: 'finalized' }));
        const stop = jest.fn(async () => true);
        const options = { mode: 'cleanup', entryIds: ['NPC:1'], instruction: 'Keep facts.' };
        const cleanup = registerLorebookTaskController({ submit, stop, isRunning: () => true });
        expect(isLorebookTaskRunning()).toBe(true);
        await submitLorebookTask(options);
        options.entryIds.push('NPC:2');
        expect(submit).toHaveBeenCalledWith({ options: { mode: 'cleanup', entryIds: ['NPC:1'], instruction: 'Keep facts.' } });
        await stopLorebookTask(); expect(stop).toHaveBeenCalledTimes(1);
        const nextCleanup = registerLorebookTaskController({ submit, stop, isRunning: () => false });
        cleanup(); expect(isLorebookTaskRunning()).toBe(false);
        await submitLorebookTask({ mode: 'audit' });
        expect(submit).toHaveBeenCalledTimes(2);
        nextCleanup();
        await expect(submitLorebookTask()).rejects.toThrow('not ready');
        await expect(stopLorebookTask()).rejects.toThrow('not ready');
    });

    test('a completed manual task cannot send an abort for an obsolete run', async () => {
        const f = fixture();
        f.deps.session.run = { mode: 'manual', agentKind: 'state-tracker', status: 'finalized' };
        expect(f.controller.isRunning()).toBe(false);
        expect(await f.controller.stop()).toBe(false);
        expect(f.deps.session.act).not.toHaveBeenCalled();
    });

    test('flushes owned edits before capturing profiles; refreshes only acknowledged state', async () => {
        const f = fixture();
        const result = await f.controller.submit({ options: { mode: 'audit' } });
        expect(f.deps.flush.mock.invocationCallOrder[0]).toBeLessThan(f.deps.resolveProfile.mock.invocationCallOrder[0]);
        expect(f.deps.session.submitTracker).toHaveBeenCalledWith({ options: { mode: 'audit' }, profileId: 'tracker', expectedProfileRevision: 4 });
        expect(result.status).toBe('finalized');
        expect(f.deps.refresh).toHaveBeenCalledWith('A');
    });

    test('failed loads and failed pending edits never queue work', async () => {
        const f = fixture(); f.failLoad();
        await expect(f.controller.submit()).rejects.toMatchObject({ code: 'LOAD_TOKEN_REQUIRED' });
        expect(f.deps.flush).not.toHaveBeenCalled();
        const g = fixture(); g.deps.flush.mockRejectedValue(new Error('Write conflict'));
        await expect(g.controller.submit()).rejects.toThrow('Write conflict');
        expect(g.deps.session.submitTracker).not.toHaveBeenCalled();
    });

    test.each(['flush', 'resolveProfile'])('navigation during %s never queues onto the new chat', async step => {
        const f = fixture();
        f.deps[step].mockImplementation(async () => { f.navigate('B'); return { id: 'tracker', revision: 4 }; });
        expect(await f.controller.submit()).toEqual({ detached: true, chatId: 'A' });
        expect(f.deps.session.submitTracker).not.toHaveBeenCalled();
    });

    test('navigation after queueing neither refreshes another campaign nor stops durable work', async () => {
        const f = fixture();
        f.deps.session.submitTracker.mockImplementation(async () => { f.navigate('B'); return { detached: true, chatId: 'A' }; });
        expect(await f.controller.submit()).toEqual({ detached: true, chatId: 'A' });
        expect(f.deps.refresh).not.toHaveBeenCalled();
        expect(f.deps.session.act).not.toHaveBeenCalled();
    });

    test('instruction and explicit connection choices are captured before asynchronous work', async () => {
        const f = fixture(); const options = { mode: 'direct', instruction: 'Original' };
        f.deps.flush.mockImplementation(async () => { options.instruction = 'Changed'; });
        await f.controller.submit({ options, connectionSettings: { connectionSource: 'profile', connectionProfileId: 'creator' } });
        expect(f.deps.readConnection).not.toHaveBeenCalled();
        expect(f.deps.resolveProfile).toHaveBeenCalledWith({ connectionSource: 'profile', connectionProfileId: 'creator' });
        expect(f.deps.session.submitTracker.mock.calls[0][0].options.instruction).toBe('Original');
    });

    test('Stop acts on manual tasks only; stopping never masquerades as a successful update', async () => {
        const f = fixture();
        expect(await f.controller.stop()).toBe(false);
        f.deps.session.run = { mode: 'manual', agentKind: 'state-tracker' };
        await f.controller.stop(); expect(f.deps.session.act).toHaveBeenCalledWith('stop');
        const cleanup = registerTrackerTaskController({ submit: async () => ({ status: 'aborted', changed: true }), stop: async () => true });
        try { expect(await runManualTracker()).toMatchObject({ success: false, status: 'cancelled', changed: true }); }
        finally { cleanup(); }
    });

    test('submission service sends intent and allowlisted connection selectors, never credentials or configuration snapshots', async () => {
        const submit = jest.fn(async () => ({ status: 'finalized', changed: false }));
        const cleanup = registerTrackerTaskController({ submit, stop: async () => true });
        try {
            await submitTrackerTask({ mode: 'update' }, { connectionSource: 'profile', connectionProfileId: 'tracker',
                apiKey: 'never-send', currentMemo: 'private memo', systemPromptTemplate: 'private prompt' });
            expect(submit).toHaveBeenCalledWith({ options: { mode: 'update' },
                connectionSettings: { connectionSource: 'profile', connectionProfileId: 'tracker' } });
            expect(await runManualTracker()).toMatchObject({ success: true, status: 'unchanged', changed: false });
            submit.mockRejectedValue(new Error('Required work failed'));
            expect(await runManualTracker()).toMatchObject({ success: false, status: 'failed', changed: false });
        } finally { cleanup(); }
    });
});

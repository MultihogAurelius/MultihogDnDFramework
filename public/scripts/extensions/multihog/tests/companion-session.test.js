import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createCompanionSession } from '../../../multihog/companion-session.js';
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: vi.fn() }));
import { captureCompanionRequest } from '../../../multihog/companion-request.js';

describe('detachable durable Companion viewer', () => {
    let chat, api, session;
    const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
    beforeEach(() => {
        vi.useFakeTimers(); chat = { state: 'loaded', chatId: 'alpha', revision: 7 };
        api = { identity: () => chat, discover: vi.fn().mockResolvedValue(null), read: vi.fn().mockResolvedValue({ id: 'run', chatId: 'alpha', status: 'running' }),
            start: vi.fn().mockResolvedValue({ runId: 'run' }), retry: vi.fn().mockResolvedValue({}), cancel: vi.fn().mockResolvedValue({}),
            capture: vi.fn().mockResolvedValue({ chatId: 'alpha', intent: { kind: 'companion-turn', text: 'Hi' } }),
            refresh: vi.fn().mockResolvedValue({}), adoptGeneration: vi.fn().mockResolvedValue({}), view: { onStatus: vi.fn() } };
        session = createCompanionSession(api);
    });
    afterEach(() => { session.detach(); vi.useRealTimers(); });
    it('discovers an existing run after reload and polls without submitting again', async () => {
        api.discover.mockResolvedValue({ id: 'run', status: 'running' });
        await session.open(); await vi.advanceTimersByTimeAsync(500);
        expect(api.read).toHaveBeenCalledOnce(); expect(api.start).not.toHaveBeenCalled();
    });
    it('detaches without aborting the job or persisting a transcript', async () => {
        await session.submit('Hi'); session.detach(); await vi.advanceTimersByTimeAsync(2000);
        expect(api.cancel).not.toHaveBeenCalled(); expect(api.read).toHaveBeenCalledOnce();
    });
    it('never displays a late result on another chat', async () => {
        let resolve; api.read.mockImplementation(() => new Promise(done => { resolve = done; }));
        const submit = session.submit('Hi'); await settle(); chat.chatId = 'beta';
        resolve({ id: 'run', status: 'succeeded', output: { generationRunId: 'narrator' } }); await submit;
        expect(api.adoptGeneration).not.toHaveBeenCalled(); expect(api.view.onStatus).not.toHaveBeenCalled();
    });
    it('refreshes committed transcript before adopting the already queued player turn', async () => {
        api.read.mockResolvedValue({ id: 'run', status: 'succeeded', output: { generationRunId: 'narrator' } });
        await session.submit('Act');
        expect(api.adoptGeneration).toHaveBeenCalledWith('narrator', 'alpha');
        expect(api.refresh.mock.invocationCallOrder.at(-1)).toBeLessThan(api.adoptGeneration.mock.invocationCallOrder[0]);
        expect(api.start).toHaveBeenCalledOnce();
    });
    it('keeps failed work actionable and blocks a second request until retry or cancellation', async () => {
        api.discover.mockResolvedValue({ id: 'run', status: 'failed', error: { message: 'Provider failed' } });
        await session.open(); await expect(session.submit('Again')).rejects.toThrow('Resolve');
        api.read.mockResolvedValue({ id: 'run', status: 'running' }); await session.act('retry');
        expect(api.retry).toHaveBeenCalledWith('run', {}); expect(api.start).not.toHaveBeenCalled();
    });
    it('cancels only through an explicit action', async () => {
        api.discover.mockResolvedValue({ id: 'run', status: 'failed' }); await session.open();
        api.read.mockResolvedValue({ id: 'run', status: 'cancelled' }); await session.act('cancel');
        expect(api.cancel).toHaveBeenCalledOnce(); expect(session.run.status).toBe('cancelled');
    });
    it('recovers a lost start acknowledgement by discovery instead of resubmitting', async () => {
        api.start.mockRejectedValueOnce(new Error('Connection lost'));
        await expect(session.submit('Hi')).rejects.toThrow('Connection lost');
        api.discover.mockResolvedValue({ id: 'run', status: 'running' }); await session.act('reconnect');
        expect(api.start).toHaveBeenCalledOnce(); expect(session.run.id).toBe('run');
    });
    it('serializes preparation and prevents double clicks from queueing two jobs', async () => {
        let resolve; api.capture.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const first = session.submit('Hi'); await expect(session.submit('Twice')).rejects.toThrow('Resolve');
        resolve({ chatId: 'alpha' }); await first; expect(api.start).toHaveBeenCalledOnce();
    });
    it('does not reattach or dispatch if the view closes during preparation', async () => {
        let resolve; api.capture.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const pending = session.submit('Hi'); session.detach(); resolve({ chatId: 'alpha' });
        await expect(pending).resolves.toEqual({ detached: true }); expect(api.start).not.toHaveBeenCalled();
    });
    it('ignores a late poll from before an explicit cancellation', async () => {
        api.discover.mockResolvedValue({ id: 'run', status: 'running' }); await session.open();
        let resolve; api.read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        await vi.advanceTimersByTimeAsync(500);
        api.read.mockResolvedValue({ id: 'run', status: 'cancelled' }); await session.act('cancel');
        resolve({ id: 'run', status: 'running' }); await settle();
        expect(session.run.status).toBe('cancelled');
    });
    it('supports temporary unloaded mode and isolates late results when navigating to a chat', async () => {
        chat = { state: 'unloaded', chatId: '', revision: 0 };
        api.getHistory = () => [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Reply' }];
        api.capture.mockResolvedValue({ scope: 'global', intent: { kind: 'companion-turn', text: 'Limbo', history: api.getHistory() } });
        let resolve; api.read.mockImplementation(() => new Promise(done => { resolve = done; }));
        session = createCompanionSession(api);
        const submit = session.submit('Limbo'); await settle();
        expect(api.capture).toHaveBeenCalledWith('Limbo', { history: [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Reply' }] });
        expect(api.refresh).toHaveBeenCalledWith('', { stage: 'queued', temporary: true, text: 'Limbo', runId: 'run' });
        chat = { state: 'loaded', chatId: 'alpha', revision: 1 };
        resolve({ id: 'run', status: 'succeeded', output: { content: 'Late limbo reply' } }); await submit;
        expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    it('does not lock temporary mode behind Reconnect when start fails before queueing', async () => {
        chat = { state: 'unloaded', chatId: '', revision: 0 };
        api.capture.mockResolvedValue({ scope: 'global', intent: { kind: 'companion-turn', text: 'Limbo', history: [] } });
        api.start.mockRejectedValueOnce(new Error('Network down'));
        session = createCompanionSession(api);
        await expect(session.submit('Limbo')).rejects.toThrow('Network down');
        expect(session.run).toBeNull();
        expect(api.view.onStatus).toHaveBeenLastCalledWith(null, null);
        api.start.mockResolvedValueOnce({ runId: 'run-2' });
        api.read.mockResolvedValueOnce({ id: 'run-2', status: 'succeeded', output: { content: 'Back online' } });
        await session.submit('Retry');
        expect(session.run.status).toBe('succeeded');
    });
});

describe('typed Companion intent capture', () => {
    function fixture() {
        const chat = { state: 'loaded', chatId: 'alpha', revision: 7 };
        const preferences = { adventureCompanionConnectionSource: 'profile', adventureCompanionConnectionProfileId: 'companion',
            adventureCompanionCompletionPresetId: 'gentle', adventureCompanionMaxTokens: 2000, connectionProfileId: 'tracker' };
        const read = vi.fn((component, { fields }) => ({ scopeId: 'alpha', revision: 3, value: Object.fromEntries(fields.map(key => [key, preferences[key]])) }));
        return { chat, read, flush: vi.fn().mockResolvedValue({}), identity: () => chat,
            getHeaders: () => ({ 'X-CSRF-Token': 'test' }),
            resolveProfile: vi.fn().mockResolvedValue({ id: 'saved', revision: 4 }) };
    }
    it('queues no prompt, transcript, configuration or secret values', async () => {
        const f = fixture(), request = await captureCompanionRequest('Hi', f);
        expect(request).toMatchObject({ callerId: 'companion-turn', expectedChatRevision: 7, expectedGlobalRevision: 3,
            expectedTrackerRevision: 3, expectedCompanionRevision: 3, intent: { kind: 'companion-turn', text: 'Hi' } });
        expect(request.messages).toBeUndefined(); expect(request.policy).toBeUndefined(); expect(request.tools).toBeUndefined();
        expect(Object.keys(request.intent.profiles)).toHaveLength(7);
        expect(f.resolveProfile).toHaveBeenCalledTimes(2);
        expect(f.resolveProfile.mock.calls[0][0].settings).toEqual({ connectionSource: 'profile', connectionProfileId: 'companion', completionPresetId: 'gentle', maxTokens: 2000 });
    });
    it('rejects navigation during profile capture', async () => {
        const f = fixture(); f.resolveProfile.mockImplementation(async () => { f.chat.chatId = 'beta'; return { id: 'saved', revision: 4 }; });
        await expect(captureCompanionRequest('Hi', f)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
    it('rejects component revision changes during profile capture', async () => {
        const f = fixture(); f.resolveProfile.mockImplementation(async () => {
            f.read.mockReturnValue({ revision: 4, value: {} }); return { id: 'saved', revision: 4 };
        });
        await expect(captureCompanionRequest('Hi', f)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
    it('captures temporary global requests without an active chat', async () => {
        const f = fixture();
        f.chat.state = 'unloaded';
        f.chat.chatId = '';
        f.chat.revision = 0;
        const request = await captureCompanionRequest('Brainstorm', {
            ...f,
            history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }],
        });
        expect(request).toMatchObject({
            callerId: 'companion-turn',
            purpose: 'Adventure Companion',
            scope: 'global',
            expectedGlobalRevision: 3,
            profileId: 'saved',
            expectedProfileRevision: 4,
            intent: {
                kind: 'companion-turn',
                text: 'Brainstorm',
                history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }],
            },
        });
        expect(request.chatId).toBeUndefined();
        expect(f.resolveProfile).toHaveBeenCalledOnce();
    });
    it('rejects unloaded temporary capture if a chat becomes active during profile resolution', async () => {
        const f = fixture();
        f.chat.state = 'unloaded';
        f.chat.chatId = '';
        f.resolveProfile.mockImplementation(async () => {
            f.chat.state = 'loaded';
            f.chat.chatId = 'alpha';
            return { id: 'saved', revision: 4 };
        });
        await expect(captureCompanionRequest('Hi', f)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
});

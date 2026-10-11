import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, tracker: {}, save: vi.fn(), popup: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.tracker, renameMemoActorValue: services.save }));
vi.mock('../../../popup.js', () => ({ callGenericPopup: services.popup, POPUP_TYPE: { INPUT: 3 } }));
import { createMemoActorRename } from '../../../multihog/memo-actor-rename.js';
const actorId = '11111111-1111-4111-8111-111111111111';

describe('revision-bound actor rename controller', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original', revision: 8 };
        services.signal = { aborted: false };
        services.tracker = { scopeId: 'original', revision: 4, value: { memoActorBindings: { [actorId]: { label: 'Sera' } } } };
        services.save.mockResolvedValue({ chatId: 'original', actorId });
    });
    it('sends only inspected immutable targets and revisions', async () => {
        const editor = createMemoActorRename(actorId);
        expect(editor.label).toBe('Sera');
        await editor.save('Captain Venn');
        expect(services.save).toHaveBeenCalledWith({ chatId: 'original', actorId, label: 'Captain Venn',
            expectedChatRevision: 8, expectedTrackerRevision: 4, mutationId: expect.any(String) });
    });
    it('retains the exact mutation after acknowledgement loss and rejects a different pending name', async () => {
        const editor = createMemoActorRename(actorId);
        services.save.mockRejectedValueOnce(new Error('Acknowledgement lost'));
        await expect(editor.save('Captain')).rejects.toThrow('Acknowledgement lost');
        const first = services.save.mock.calls[0][0];
        await expect(editor.save('Other')).rejects.toThrow('pending rename');
        await editor.save('Captain');
        expect(services.save.mock.calls[1][0]).toEqual(first);
    });
    it('rejects a changed tracker revision without rebasing', async () => {
        const editor = createMemoActorRename(actorId);
        services.tracker.revision++;
        await expect(editor.save('Captain')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.save).not.toHaveBeenCalled();
    });
    it('rejects navigation including an A-to-B-to-A return', async () => {
        const editor = createMemoActorRename(actorId);
        services.signal.aborted = true;
        await expect(editor.save('Captain')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.save).not.toHaveBeenCalled();
    });
    it('detaches acknowledged results after navigation', async () => {
        const editor = createMemoActorRename(actorId);
        services.save.mockImplementation(async () => { services.signal.aborted = true; return { actorId }; });
        await expect(editor.save('Captain')).resolves.toMatchObject({ detached: true });
    });
    it('rejects malformed labels and unbound actors', async () => {
        expect(() => createMemoActorRename('missing')).toThrow();
        const editor = createMemoActorRename(actorId);
        for (const label of ['', 'Sera: 10 HP', '[PARTY]', 'two\nlines', 'x'.repeat(501)]) {
            await expect(editor.save(label)).rejects.toThrow();
        }
        expect(services.save).not.toHaveBeenCalled();
    });
});

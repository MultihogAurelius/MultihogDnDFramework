import { describe, expect, jest, test } from '@jest/globals';
import { captureArchitectTask } from '../public/scripts/multihog/architect-actions.js';

function fixture(response = {}) {
    const controller = new AbortController();
    let identity = { state: 'loaded', chatId: 'original', revision: 3, loadToken: 'token' };
    const submit = jest.fn(async () => response);
    const references = jest.fn(async () => ({ books: [], characters: [], issues: [] }));
    const notifyError = jest.fn();
    const task = captureArchitectTask({ getIdentity: () => identity, getViewSignal: () => controller.signal,
        submit, references, notifyError });
    return { task, submit, references, notifyError, controller, switchChat() { identity = { ...identity, chatId: 'other' }; } };
}

const acknowledged = output => ({ status: 'finalized', jobs: [
    { kind: 'map-architect', status: 'succeeded', output: { ok: true, ...output } },
] });

describe('captured manual Map Architect action', () => {
    test('reports success only with a committed compact ID and passes a cloned intent', async () => {
        const f = fixture(acknowledged({ createdRootOperationIndex: 2,
            created: [{ operationIndex: 2, id: 'LOC:104' }], siteRoot: 'Old Keep' }));
        const intent = { mode: 'infer', siteId: 'LOC:3', referenceBookIds: [1] };
        expect(await f.task.run(intent)).toMatchObject({ success: true, entryId: 'LOC:104', siteRoot: 'Old Keep' });
        expect(f.submit).toHaveBeenCalledWith(intent);
        expect(f.submit.mock.calls[0][0]).not.toBe(intent);
    });

    test('existing-map acknowledgement needs no creation mapping', async () => {
        expect(await fixture(acknowledged({ entryId: 'LOC:9', existing: true })).task.run())
            .toMatchObject({ success: true, entryId: 'LOC:9', existing: true });
    });

    test.each([
        { status: 'aborted' }, { status: 'barrier_failed' },
        { status: 'finalized', jobs: [] },
        { status: 'finalized', jobs: [{ kind: 'map-architect', status: 'waived', output: { ok: true } }] },
        acknowledged({}),
    ])('never claims an unacknowledged map: %j', async response => {
        expect((await fixture(response).task.run()).success).toBe(false);
    });

    test('does not submit or fetch references after navigation', async () => {
        const f = fixture(); f.switchChat();
        expect(await f.task.references()).toBeNull();
        expect(await f.task.run()).toMatchObject({ detached: true, success: false });
        expect(f.references).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    });

    test('drops reference results if the dialog view was detached during lookup', async () => {
        const f = fixture();
        f.references.mockImplementation(async () => { f.controller.abort(); return { books: [{ id: 1 }] }; });
        expect(await f.task.references()).toBeNull();
        expect(f.references).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'original', revision: 3, loadToken: 'token' }));
    });

    test('a late successful job cannot attach to the new chat', async () => {
        const f = fixture();
        f.submit.mockImplementation(async () => { f.switchChat(); return acknowledged({ entryId: 'LOC:9' }); });
        expect(await f.task.run()).toMatchObject({ success: false, detached: true, chatId: 'original' });
    });

    test('reports a current-view failure without fabricating success', async () => {
        const f = fixture(); f.submit.mockRejectedValue(Object.assign(new Error('Revision conflict'), { code: 'REVISION_CONFLICT' }));
        expect(await f.task.run()).toMatchObject({ success: false, code: 'REVISION_CONFLICT' });
        expect(f.notifyError).toHaveBeenCalledWith('Revision conflict');
    });
});

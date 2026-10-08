import { describe, expect, jest, test } from '@jest/globals';
import { captureLorebookTask } from '../public/scripts/multihog/lorebook-actions.js';

function fixture() {
    let chatId = 'A';
    let view = new AbortController();
    const deps = { getIdentity: () => ({ chatId }), getViewSignal: () => view.signal,
        submit: jest.fn(async () => ({ status: 'finalized', chatId: 'A' })), notifyError: jest.fn() };
    return { deps, action: captureLorebookTask(deps), navigate(id) { view.abort(); view = new AbortController(); chatId = id; } };
}

describe('manual Lorebook UI intents', () => {
    test('clones only intent and waits for the acknowledged outcome', async () => {
        const f = fixture();
        const options = { mode: 'cleanup', entryIds: ['NPC:1'], instruction: 'Keep names.' };
        let finish;
        f.deps.submit.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.action.run(options);
        options.entryIds.push('NPC:2');
        expect(f.deps.submit).toHaveBeenCalledWith({ mode: 'cleanup', entryIds: ['NPC:1'], instruction: 'Keep names.' });
        finish({ status: 'finalized', chatId: 'A' });
        await expect(pending).resolves.toMatchObject({ success: true, status: 'finalized', chatId: 'A' });
    });

    test.each(['B', 'A'])('a dialog or draft save cannot retarget onto a new/revisited view %s', async chatId => {
        const f = fixture(); f.navigate(chatId);
        expect(f.action.isCurrent()).toBe(false);
        await expect(f.action.run({ mode: 'direct', instruction: 'Original campaign only.' }))
            .resolves.toMatchObject({ success: false, detached: true, chatId: 'A' });
        expect(f.deps.submit).not.toHaveBeenCalled();
    });

    test('a task finishing after navigation does not report success to the new view', async () => {
        const f = fixture(); f.deps.submit.mockImplementation(async () => { f.navigate('B'); return { status: 'finalized' }; });
        await expect(f.action.run()).resolves.toMatchObject({ success: false, detached: true });
    });

    test('errors are visible only in the owning view and never claim success', async () => {
        const f = fixture();
        f.deps.submit.mockRejectedValue(Object.assign(new Error('Revision conflict.'), { code: 'REVISION_CONFLICT' }));
        await expect(f.action.run()).resolves.toMatchObject({ success: false, status: 'failed', code: 'REVISION_CONFLICT' });
        expect(f.deps.notifyError).toHaveBeenCalledWith('Revision conflict.');
        f.deps.notifyError.mockClear();
        f.deps.submit.mockImplementation(async () => { f.navigate('B'); throw new Error('Late failure.'); });
        await expect(f.action.run()).resolves.toMatchObject({ detached: true });
        expect(f.deps.notifyError).not.toHaveBeenCalled();
    });

    test.each(['aborted', 'failed'])('terminal %s is not a successful pass', async status => {
        const f = fixture(); f.deps.submit.mockResolvedValue({ status });
        await expect(f.action.run()).resolves.toMatchObject({ success: false, status });
    });
});

import { describe, expect, it, vi } from 'vitest';
import { captureWorldTask } from '../../../multihog/world-actions.js';

function fixture(result = { status: 'finalized', jobs: [{ kind: 'world-progression', status: 'succeeded', output: { ok: true, periodLabel: 'Day 2' } }] }) {
    let chatId = 'A'; const view = new AbortController();
    const submit = vi.fn(async () => result), notifyError = vi.fn();
    const task = captureWorldTask({ submit, notifyError, getIdentity: () => ({ chatId }), getViewSignal: () => view.signal });
    return { task, submit, notifyError, navigate(id) { chatId = id; view.abort(); } };
}
describe('manual World actions', () => {
    it('reports success only for an acknowledged report and passes only captured intent', async () => {
        const f = fixture(); expect(await f.task.run({ instruction: 'Tariffs' })).toMatchObject({ success: true, ok: true, periodLabel: 'Day 2' });
        expect(f.submit).toHaveBeenCalledWith({ instruction: 'Tariffs' });
    });
    it.each([{ status: 'barrier_failed' }, { status: 'aborted' }, { status: 'finalized', jobs: [] },
        { status: 'finalized', jobs: [{ kind: 'world-progression', status: 'succeeded', output: { skipped: 'not_due' } }] }])
    ('does not turn a failed, stopped, missing or skipped result into success (case %#)', async result => {
        expect(await fixture(result).task.run()).toMatchObject({ success: false });
    });
    it('detaches across navigation before a dialog submits or after a task commits, including revisited chats', async () => {
        const before = fixture(); before.navigate('B'); before.navigate('A');
        expect(await before.task.run()).toMatchObject({ detached: true }); expect(before.submit).not.toHaveBeenCalled();
        const after = fixture(); after.submit.mockImplementation(async () => { after.navigate('B'); return { status: 'finalized' }; });
        expect(await after.task.run()).toMatchObject({ detached: true }); expect(after.notifyError).not.toHaveBeenCalled();
    });
    it('reports a current failure without claiming success', async () => {
        const f = fixture(); f.submit.mockRejectedValue(Object.assign(new Error('Stale memo'), { code: 'REVISION_CONFLICT' }));
        expect(await f.task.run()).toMatchObject({ success: false, code: 'REVISION_CONFLICT' });
        expect(f.notifyError).toHaveBeenCalledWith('Stale memo');
    });
    it('requires an acknowledged consolidation result rather than accepting an ordinary report', async () => {
        const f = fixture();
        expect(await f.task.run({ mode: 'consolidate', count: 7 })).toMatchObject({ success: false });
        const compressed = fixture({ status: 'finalized', jobs: [{ kind: 'world-progression', status: 'succeeded',
            output: { ok: true, mode: 'consolidate', periodLabel: 'Days 1–7', count: 7 } }] });
        expect(await compressed.task.run({ mode: 'consolidate', count: 7 })).toMatchObject({ success: true, count: 7, periodLabel: 'Days 1–7' });
        expect(compressed.submit).toHaveBeenCalledWith({ mode: 'consolidate', count: 7 });
    });
    it('accepts a source only after its map-field write is acknowledged', async () => {
        expect(await fixture().task.run({ mode: 'source', lookback: 30 })).toMatchObject({ success: false });
        const source = fixture({ status: 'finalized', jobs: [{ kind: 'world-progression', status: 'succeeded',
            output: { ok: true, mode: 'source', summary: 'Civic tensions.' } }] });
        expect(await source.task.run({ mode: 'source', lookback: 30 })).toMatchObject({ success: true, summary: 'Civic tensions.' });
    });
    it('requires the acknowledged Skeleton job before claiming entries were created', async () => {
        expect(await fixture().task.run({ mode: 'skeleton', append: false })).toMatchObject({ success: false });
        const seeds = fixture({ status: 'finalized', jobs: [{ kind: 'world-progression', status: 'succeeded',
            output: { ok: true, mode: 'skeleton', count: 3, append: true } }] });
        expect(await seeds.task.run({ mode: 'skeleton', append: true })).toMatchObject({ success: true, count: 3 });
    });
});

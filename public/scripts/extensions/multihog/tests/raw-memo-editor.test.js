import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRawMemoEditor, bindRawMemoEditor, renderCommittedMemo } from '../../../multihog/raw-memo-editor.js';

afterEach(() => vi.useRealTimers());
function fixture() {
    let target = { state: 'loaded', chatId: 'a' }, revision = 3;
    const fence = new AbortController(), drains = new Set();
    const read = vi.fn(component => ({ scopeId: 'a', component, revision, value: component === 'tracker'
        ? { currentMemo: 'Before', quests: [{ id: 'old', status: 'completed' }] } : { syspromptModules: {} } }));
    const commit = vi.fn(async (value, options) => ({ scopeId: options.chatId, component: 'tracker', revision: ++revision, value }));
    const saved = vi.fn(), error = vi.fn();
    const options = { identity: () => target, signal: () => fence.signal, read, commit, onSaved: saved, onError: error,
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: vi.fn(() => 'memo-id') };
    return { editor: createRawMemoEditor(options), options, commit, saved, error, drains, fence,
        navigate() { target = { state: 'loaded', chatId: 'b' }; } };
}

describe('captured raw memo drafts', () => {
    it('coalesces typing for 600ms and writes only tracker memo and quests together', async () => {
        vi.useFakeTimers(); const f = fixture();
        f.editor.stage('First'); f.editor.stage('Final');
        await vi.advanceTimersByTimeAsync(599); expect(f.commit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ currentMemo: 'Final', quests: [{ id: 'old', status: 'completed' }] },
            { chatId: 'a', component: 'tracker', expectedRevision: 3, mutationId: 'memo-id' });
        expect(f.saved).toHaveBeenCalledWith({ memo: 'Final', source: 'Final' }); expect(f.drains.size).toBe(0);
    });
    it('joins navigation drains and retains an exact failed envelope ahead of newer typing', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new TypeError('lost ack'));
        f.editor.stage('One'); await expect([...f.drains][0]()).rejects.toThrow('lost ack');
        expect(f.saved).not.toHaveBeenCalled(); expect(f.drains.size).toBe(1);
        f.editor.stage('Two', 0); await f.editor.flush();
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.commit.mock.calls[2][0].currentMemo).toBe('Two');
        expect(f.commit.mock.calls[2][1].expectedRevision).toBe(4); expect(f.drains.size).toBe(0);
    });
    it('preserves text typed while an earlier save is in flight', async () => {
        const f = fixture(); let finish;
        f.commit.mockImplementationOnce((value, options) => new Promise(resolve => { finish = () => resolve({ scopeId: 'a', component: 'tracker', revision: options.expectedRevision + 1, value }); }));
        f.editor.stage('One', 0); const pending = f.editor.flush();
        f.editor.stage('Two', 0); finish(); await pending;
        expect(f.commit.mock.calls[1][0].currentMemo).toBe('Two');
        expect(f.saved.mock.calls.map(([result]) => result.source)).toEqual(['One', 'Two']);
    });
    it('does not dispatch after navigation and discards detached timers without publishing late replies', async () => {
        vi.useFakeTimers(); const f = fixture(); f.editor.stage('One'); f.fence.abort();
        await vi.advanceTimersByTimeAsync(600); expect(f.commit).not.toHaveBeenCalled(); expect(f.drains.size).toBe(0);
        await expect(f.editor.flush()).resolves.toBeUndefined();
        const g = fixture(); g.navigate(); expect(() => g.editor.stage('Wrong')).toThrow('campaign changed');
    });
    it('rejects an in-place identity change even when no abort event was delivered', async () => {
        const target = { state: 'loaded', chatId: 'a' }, f = fixture();
        const editor = createRawMemoEditor({ ...f.options, identity: () => target });
        editor.stage('One', 0); target.chatId = 'b';
        await expect(editor.flush()).rejects.toThrow('campaign changed');
        expect(f.commit).not.toHaveBeenCalled();
    });
    it('reconciles newly completed quests rather than persisting only their stripped memo', async () => {
        const f = fixture(); const quest = { id: 'new', title: 'Deliver', status: 'completed' };
        f.editor.stage(`[QUESTS]\n${JSON.stringify([quest])}\n[/QUESTS]`, 0); await f.editor.flush();
        expect(f.commit.mock.calls[0][0].quests).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'new', status: 'completed' })]));
        expect(f.commit.mock.calls[0][0].currentMemo).not.toContain('Deliver');
    });
    it('rejects malformed acknowledgement and leaves a conflicting draft pending', async () => {
        const f = fixture(); f.commit.mockResolvedValueOnce({ scopeId: 'b', component: 'tracker', revision: 4, value: { currentMemo: 'One', quests: [] } });
        f.editor.stage('One', 0); await expect(f.editor.flush()).rejects.toThrow('Invalid memo');
        expect(f.editor.hasPending).toBe(true); expect(f.saved).not.toHaveBeenCalled(); expect(f.error).toHaveBeenCalledOnce();
    });
    it('does not accept an acknowledgement which lost the archived quests', async () => {
        const f = fixture();
        f.commit.mockResolvedValueOnce({ scopeId: 'a', component: 'tracker', revision: 4, value: { currentMemo: 'One', quests: [] } });
        f.editor.stage('One', 0); await expect(f.editor.flush()).rejects.toThrow('Invalid memo');
        expect(f.saved).not.toHaveBeenCalled();
    });
    it('keeps staged textarea text out of committed rendering and does not overwrite newer text on acknowledgement', () => {
        let listener, hooks; const stage = vi.fn(), saved = vi.fn();
        const textarea = { value: 'Typed', addEventListener: (_name, fn) => { listener = fn; } };
        bindRawMemoEditor(textarea, { editable: () => true, saved, createEditor: options => {
            hooks = options; return { stage, isCurrent: () => true, hasPending: true };
        } });
        listener(); renderCommittedMemo(textarea, 'Committed'); expect(textarea.value).toBe('Typed');
        textarea.value = 'New typing'; hooks.onSaved({ source: 'Typed', memo: 'Canonical' });
        expect(textarea.value).toBe('New typing'); expect(stage).toHaveBeenCalledWith('Typed', 600);
    });
});

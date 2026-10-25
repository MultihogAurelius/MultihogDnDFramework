import { describe, expect, it, vi } from 'vitest';
import { createQuestArchiveEditor, bindQuestArchiveDismissals } from '../../../multihog/quest-archive-control.js';

function fixture() {
    let target = { state: 'loaded', chatId: 'a' };
    const fence = new AbortController();
    const quests = [{ id: 'done', status: 'completed', extra: { untouched: true } }, { id: 'live', status: 'active' }, { id: 'failed', status: 'failed' }];
    const read = vi.fn(() => ({ scopeId: 'a', component: 'tracker', revision: 7, value: { quests } }));
    const commit = vi.fn(async (value, options) => ({ scopeId: options.chatId, component: options.component, revision: options.expectedRevision + 1, value }));
    const options = { read, commit, identity: () => target, signal: () => fence.signal, mutationId: vi.fn(() => 'dismiss-id') };
    return { editor: createQuestArchiveEditor(options), options, commit, quests, fence, navigate() { target = { state: 'loaded', chatId: 'b' }; } };
}

describe('campaign-owned quest dismissal', () => {
    it('writes only archived quests at the captured tracker revision without mutating the source', async () => {
        const f = fixture();
        expect(await f.editor.dismiss('done')).toEqual({ ok: true, changed: true });
        expect(f.options.read).toHaveBeenCalledWith('tracker', { chatId: 'a', fields: ['quests'] });
        expect(f.commit).toHaveBeenCalledWith({ quests: f.quests.slice(1) }, { chatId: 'a', component: 'tracker', expectedRevision: 7, mutationId: 'dismiss-id' });
        expect(f.quests).toHaveLength(3);
        await f.editor.dismiss('failed'); expect(f.commit.mock.calls[1][1].expectedRevision).toBe(8);
        await expect(f.editor.dismiss('live')).rejects.toThrow('Only archived');
        expect(await f.editor.dismiss('missing')).toEqual({ ok: true, changed: false });
    });
    it('singleflights and retains the identical envelope after a lost acknowledgement', async () => {
        const f = fixture(); let fail;
        f.commit.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        const a = f.editor.dismiss('done'), b = f.editor.dismiss('done');
        expect(f.commit).toHaveBeenCalledTimes(1);
        fail(new Error('lost ack')); await expect(a).rejects.toThrow('lost ack'); await expect(b).rejects.toThrow('lost ack');
        await expect(f.editor.dismiss('failed')).rejects.toThrow('pending quest');
        await f.editor.dismiss('done'); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.options.mutationId).toHaveBeenCalledTimes(1);
    });
    it('fences navigation and same-chat reload before dispatch and publication', async () => {
        const f = fixture(); f.navigate(); await expect(f.editor.dismiss('done')).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.commit).not.toHaveBeenCalled();
        const g = fixture(); let finish;
        g.commit.mockImplementationOnce((value, options) => new Promise(resolve => { finish = () => resolve({ scopeId: 'a', component: 'tracker', revision: options.expectedRevision + 1, value }); }));
        const pending = g.editor.dismiss('done'); g.fence.abort(); finish();
        expect(await pending).toEqual({ ok: false, detached: true });
    });
    it('fails closed on conflicts and invalid acknowledgements', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
        await expect(f.editor.dismiss('done')).rejects.toThrow('conflict');
        f.commit.mockResolvedValueOnce({ scopeId: 'b', component: 'tracker', revision: 8, value: { quests: [] } });
        await expect(f.editor.dismiss('done')).rejects.toThrow('Invalid quest');
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        await expect(f.editor.dismiss('')).rejects.toThrow('quest ID');
    });
    it('rejects unloaded or foreign campaign views rather than treating them as an empty archive', () => {
        const f = fixture();
        expect(() => createQuestArchiveEditor({ ...f.options, identity: () => ({ state: 'failed' }) })).toThrow('loaded quest campaign');
        expect(() => createQuestArchiveEditor({ ...f.options, read: () => ({ scopeId: 'b', revision: 7 }) })).toThrow('not loaded');
        expect(f.commit).not.toHaveBeenCalled();
    });
    it('keeps controls disabled until acknowledgement, reports failures and refreshes only on success', async () => {
        let click, finish;
        const button = { disabled: false, getAttribute: () => 'done', addEventListener: (_name, listener) => { click = listener; } };
        const root = { querySelectorAll: () => [button] }, refresh = vi.fn(), report = vi.fn();
        const dismiss = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        bindQuestArchiveDismissals(root, { refresh, report, createEditor: () => ({ isCurrent: () => true, dismiss }) });
        const pending = click({ stopPropagation() {} });
        expect(button.disabled).toBe(true); expect(refresh).not.toHaveBeenCalled();
        await click({ stopPropagation() {} }); expect(dismiss).toHaveBeenCalledTimes(1);
        finish({ ok: true }); await pending; expect(refresh).toHaveBeenCalledTimes(1); expect(button.disabled).toBe(false);
        dismiss.mockRejectedValueOnce(new Error('conflict')); await click({ stopPropagation() {} });
        expect(report).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledTimes(1);
    });
    it('does not refresh or report into a detached panel when its acknowledgement arrives late', async () => {
        let click, finish, current = true;
        const button = { disabled: false, getAttribute: () => 'done', addEventListener: (_name, listener) => { click = listener; } };
        const refresh = vi.fn(), report = vi.fn();
        bindQuestArchiveDismissals({ querySelectorAll: () => [button] }, { refresh, report, createEditor: () => ({
            isCurrent: () => current, dismiss: () => new Promise(resolve => { finish = resolve; }),
        }) });
        const pending = click({ stopPropagation() {} }); current = false; finish({ ok: true }); await pending;
        expect(refresh).not.toHaveBeenCalled(); expect(report).not.toHaveBeenCalled();
    });
    it('replaces the old listener when the same card is bound again', async () => {
        const button = new EventTarget(); button.getAttribute = () => 'done';
        const root = { querySelectorAll: () => [button] };
        const oldDismiss = vi.fn(), dismiss = vi.fn(async () => ({ ok: true })), refresh = vi.fn();
        bindQuestArchiveDismissals(root, { createEditor: () => ({ isCurrent: () => true, dismiss: oldDismiss }) });
        bindQuestArchiveDismissals(root, { refresh, createEditor: () => ({ isCurrent: () => true, dismiss }) });
        button.dispatchEvent(new Event('click'));
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(dismiss).toHaveBeenCalledOnce(); expect(oldDismiss).not.toHaveBeenCalled();
    });
});

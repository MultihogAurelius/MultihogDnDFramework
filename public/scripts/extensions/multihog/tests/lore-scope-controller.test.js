import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
import { createLoreScopeController, readRouterStatus } from '../../../multihog/lore-scope-controller.js';

function fixture() {
    let target = { chatId: 'chat-a', scopeId: 'scope-a', signal: new AbortController().signal };
    const context = () => target;
    const snapshot = { scopeId: 'scope-a', scopeState: { revision: 3, value: { activeRouterKeys: ['NPC:1'] } },
        entries: [{ id: 'NPC:1', entry: { comment: 'Sera', content: 'Captain' } }] };
    const request = vi.fn(async (url, init) => ({ ok: true, json: async () => url.endsWith('/view') ? structuredClone(snapshot)
        : { ...JSON.parse(init.body), changed: true, revision: 4 } }));
    const flush = vi.fn(async () => {}), refresh = vi.fn(async () => {}), notify = vi.fn();
    const controller = createLoreScopeController({ context, request, flush, refresh, notify, headers: () => ({}), mutationId: () => 'intent-1',
        manifestTarget: item => item.owner });
    const manifest = id => ({ id, owner: { ...target, id, revision: 3 } });
    return { controller, request, flush, refresh, notify, snapshot,
        manifest,
        navigate() { target = { chatId: 'chat-b', scopeId: 'scope-b', signal: new AbortController().signal }; },
        idle() { target = null; } };
}
describe('owned active-lore scope controller', () => {
    it('marks an inspection failure as detached if its original campaign was left', async () => {
        const f = fixture(); let fail;
        f.request.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        const pending = f.controller.inspect(); f.navigate(); fail(new Error('Read failed late'));
        await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    });
    it('clears only the log using the inspected scope revision without an entry or a state snapshot', async () => {
        const f = fixture(), view = await f.controller.inspect();
        await f.controller.mutate(view, { action: 'clear-log' });
        expect(JSON.parse(f.request.mock.calls[1][1].body)).toEqual({ scopeId: 'scope-a', expectedRevision: 3,
            mutationId: 'intent-1', action: 'clear-log' });
        expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ source: 'clear-log', affectedIds: [] }));
        expect(view.scopeState.value.activeRouterKeys).toEqual(['NPC:1']);
        const manifest = f.controller.fromManifest(f.manifest('NPC:1'));
        await expect(f.controller.mutate(manifest, { action: 'clear-log' })).rejects.toThrow('valid scoped');
    });
    it('pins an inactive inspected manifest ID without rereading another scope or copying a body', async () => {
        const f = fixture(), item = f.manifest('NPC:99');
        const view = f.controller.fromManifest(item);
        await f.controller.mutate(view, { action: 'set-pin', id: item.id, pinned: true });
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(JSON.parse(f.request.mock.calls[0][1].body)).toEqual({ scopeId: 'scope-a', expectedRevision: 3,
            mutationId: 'intent-1', action: 'set-pin', id: 'NPC:99', pinned: true });
        expect(f.controller.fromManifest(item)).toBe(view);
    });
    it('does not infer missing manifest targets or redirect a stamped target after navigation', async () => {
        const f = fixture(); expect(() => f.controller.fromManifest({ id: 'NPC:1' })).toThrow('inspected');
        const item = f.manifest('NPC:1'); f.navigate();
        expect(() => f.controller.fromManifest(item)).toThrow('campaign changed');
        expect(f.request).not.toHaveBeenCalled();
    });
    it('does not substitute a pending manifest-only target for the active-body view', async () => {
        const f = fixture(), view = f.controller.fromManifest(f.manifest('NPC:99'));
        let finish; f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.controller.mutate(view, { action: 'set-pin', id: 'NPC:99', pinned: true });
        const activeView = await f.controller.inspect();
        expect(activeView.entries.map(row => row.id)).toEqual(['NPC:1']); finish(); await pending;
    });
    it('reads active views without whole-state saves and no campaign means no request', async () => {
        const f = fixture(); const view = await f.controller.inspect();
        expect(f.request).toHaveBeenCalledWith('/api/worldinfo/scope/view', expect.objectContaining({ body: '{"scopeId":"scope-a"}' }));
        expect(f.flush).not.toHaveBeenCalled(); expect(f.controller.isCurrent(view)).toBe(true);
        f.idle(); expect(await f.controller.inspect()).toBeNull(); expect(f.request).toHaveBeenCalledTimes(1);
    });
    it('sends a revision-bound leaf intent and adopts only acknowledged state', async () => {
        const f = fixture(); const view = await f.controller.inspect();
        const result = await f.controller.mutate(view, { action: 'set-pin', id: 'NPC:1', pinned: false });
        const body = JSON.parse(f.request.mock.calls[1][1].body);
        expect(body).toEqual({ scopeId: 'scope-a', expectedRevision: 3, mutationId: 'intent-1', action: 'set-pin', id: 'NPC:1', pinned: false });
        expect(f.refresh).toHaveBeenCalledWith('chat-a'); expect(f.notify).toHaveBeenCalledOnce();
        expect(await f.controller.mutate(view, { action: 'set-pin', id: 'NPC:1', pinned: false })).toBe(result);
        expect(f.request).toHaveBeenCalledTimes(2);
    });
    it('retains the same failed retry envelope across renderer refreshes', async () => {
        const f = fixture(); const view = await f.controller.inspect(); f.request.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        await expect(f.controller.mutate(view, { action: 'deactivate', id: 'NPC:1' })).rejects.toThrow('Lost acknowledgement');
        expect(await f.controller.inspect()).toBe(view);
        await f.controller.mutate(view, { action: 'deactivate', id: 'NPC:1' });
        expect(f.request.mock.calls[1][1].body).toBe(f.request.mock.calls[2][1].body);
        expect(f.notify).toHaveBeenCalledOnce();
    });
    it('navigation during flush prevents dispatch; late acknowledgements cannot publish into another chat', async () => {
        const f = fixture(); const view = await f.controller.inspect(); let finish;
        f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.controller.mutate(view, { action: 'deactivate', id: 'NPC:1' });
        f.navigate(); finish(); await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.request).toHaveBeenCalledTimes(1); expect(f.notify).not.toHaveBeenCalled();
        const g = fixture(), otherView = await g.controller.inspect();
        g.request.mockImplementationOnce((_url, init) => new Promise(resolve => { finish = () => resolve({ ok: true,
            json: async () => ({ ...JSON.parse(init.body), changed: true, revision: 4 }) }); }));
        const dispatched = g.controller.mutate(otherView, { action: 'deactivate', id: 'NPC:1' });
        await vi.waitFor(() => expect(g.request).toHaveBeenCalledTimes(2)); g.navigate(); finish();
        expect(await dispatched).toMatchObject({ detached: true }); expect(g.refresh).not.toHaveBeenCalled(); expect(g.notify).not.toHaveBeenCalled();
    });
    it('rejects foreign bodies, malformed state and acknowledgements', async () => {
        const f = fixture(); f.snapshot.entries.push({ id: 'NPC:2', entry: { content: 'Foreign' } });
        await expect(f.controller.inspect()).rejects.toThrow('Invalid scoped');
        f.snapshot.entries.pop(); f.snapshot.scopeState.value = 'not an object';
        await expect(f.controller.inspect()).rejects.toThrow('Incomplete');
        const g = fixture(), view = await g.controller.inspect();
        g.request.mockResolvedValueOnce({ ok: true, json: async () => ({ scopeId: 'foreign', revision: 4 }) });
        await expect(g.controller.mutate(view, { action: 'deactivate', id: 'NPC:1' })).rejects.toThrow('acknowledgement');
        expect(g.refresh).not.toHaveBeenCalled(); expect(g.notify).not.toHaveBeenCalled();
    });
    it('reads World Progression status only from owning configuration, scheduler and tracker fields', () => {
        const read = vi.fn((_component, options) => ({ scopeId: options.chatId, value: {} }));
        readRouterStatus({ read, context: () => ({ chatId: 'chat-a' }) });
        expect(read.mock.calls).toEqual([
            ['global-config', { fields: ['worldProgressionEnabled', 'worldProgressionIntervalHours'] }],
            ['scheduler', { chatId: 'chat-a', fields: ['worldProgressionLastFiredPeriodLabel'] }],
            ['tracker', { chatId: 'chat-a', fields: ['currentMemo'] }],
        ]);
    });
});

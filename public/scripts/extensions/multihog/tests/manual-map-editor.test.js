import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManualMapEditor } from '../../../multihog/manual-map-editor.js';

function fixture() {
    let target = { chatId: 'chat-a', scopeId: 'scope-a', signal: new AbortController().signal };
    const view = { chatId: 'chat-a', scopeId: 'scope-a', siteId: 'LOC:1', bookRevision: 7,
        expectedRevisions: { tracker: 3, map: 2, scheduler: 1, 'campaign-config': 4 }, document: { site: 'Ward', areas: [] } };
    const request = vi.fn(async (url, init) => ({ ok: true, json: async () => url.endsWith('/inspect') ? structuredClone(view)
        : { ok: true, chatId: 'chat-a', entryId: 'LOC:1',
            [JSON.parse(init.body).command.type === 'detach-map' ? 'mapRemoved' : 'mapReplaced']: true, affectedIds: ['LOC:1'],
            mutationId: JSON.parse(init.body).mutationId } }));
    const flush = vi.fn(async () => {}), refresh = vi.fn(async () => {});
    return { view, request, flush, refresh, options: { context: () => target, request, flush, refresh, mutationId: () => 'map-edit-1' },
        navigate() { target = { chatId: 'chat-b', scopeId: 'scope-b' }; } };
}
describe('captured manual map editor', () => {
    it('detaches using the same inspected revisions and does not accept a second action on that view', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options);
        expect(await editor.detach()).toMatchObject({ mapRemoved: true });
        expect(JSON.parse(f.request.mock.calls[1][1].body).command).toEqual({ type: 'detach-map' });
        await expect(editor.save(editor.document)).rejects.toThrow('pending map edit');
    });
    it('serializes overlapping retries and freezes the map before yielding to flush', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options); let finish;
        f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const document = editor.document, pending = editor.save(document), retry = editor.save(document);
        document.site = 'Changed after click'; finish(); await Promise.all([pending, retry]);
        expect(f.request).toHaveBeenCalledTimes(2);
        expect(JSON.parse(f.request.mock.calls[1][1].body).command.document.site).toBe('Ward');
    });
    it('rejects navigation during its preflight drain without dispatching an inspection', async () => {
        const f = fixture(); let finish;
        f.flush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = createManualMapEditor('LOC:1', f.options); f.navigate(); finish();
        await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(f.request).not.toHaveBeenCalled();
    });
    it('inspects one immutable ID and sends only its captured revisions and edited map', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options);
        const document = editor.document; document.areas.push({ name: 'Square' });
        const result = await editor.save(document);
        expect(result.document).toBeUndefined();
        expect(JSON.parse(f.request.mock.calls[1][1].body)).toEqual({ chatId: 'chat-a', siteId: 'LOC:1', expectedBookRevision: 7,
            expectedRevisions: f.view.expectedRevisions, mutationId: 'map-edit-1', command: { type: 'replace-map', document } });
        expect(f.refresh).toHaveBeenCalledWith('chat-a'); expect(editor.document.areas).toEqual([]);
    });
    it('retains the exact retry envelope and refuses to substitute another draft after acknowledgement loss', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options);
        f.request.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        await expect(editor.save(editor.document)).rejects.toThrow('Lost acknowledgement');
        await expect(editor.save({ site: 'Different' })).rejects.toThrow('pending map edit');
        await editor.save(editor.document);
        expect(f.request.mock.calls[1][1].body).toBe(f.request.mock.calls[2][1].body);
    });
    it('does not dispatch a detached edit or publish a late acknowledgement into the new campaign', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options);
        f.navigate(); await expect(editor.save(editor.document)).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.request).toHaveBeenCalledTimes(1);
        const g = fixture(), next = await createManualMapEditor('LOC:1', g.options); let finish;
        g.request.mockImplementationOnce((_url, init) => new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({
            chatId: 'chat-a', entryId: 'LOC:1', mapReplaced: true, affectedIds: ['LOC:1'], mutationId: JSON.parse(init.body).mutationId,
        }) }); }));
        const pending = next.save(next.document); await vi.waitFor(() => expect(g.request).toHaveBeenCalledTimes(2));
        g.navigate(); finish(); expect(await pending).toMatchObject({ detached: true }); expect(g.refresh).not.toHaveBeenCalled();
    });
    it('retries only refresh after a valid acknowledged save and blocks malformed inspection/acknowledgement', async () => {
        const f = fixture(), editor = await createManualMapEditor('LOC:1', f.options);
        f.refresh.mockRejectedValueOnce(new Error('Refresh failed'));
        await expect(editor.save(editor.document)).rejects.toThrow('Refresh failed');
        await editor.save(editor.document); expect(f.request).toHaveBeenCalledTimes(2);
        const g = fixture(); g.view.bookRevision = undefined;
        await expect(createManualMapEditor('LOC:1', g.options)).rejects.toThrow('Invalid map inspection');
        const h = fixture(), other = await createManualMapEditor('LOC:1', h.options);
        h.request.mockResolvedValueOnce({ ok: true, json: async () => ({ chatId: 'chat-b' }) });
        await expect(other.save(other.document)).rejects.toThrow('Invalid map acknowledgement'); expect(h.refresh).not.toHaveBeenCalled();
    });
});

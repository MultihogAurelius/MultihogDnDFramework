import { describe, expect, it, vi } from 'vitest';
import { openEvolutionSiteEditor } from '../../../multihog/evolution-site-editor.js';

async function fixture() {
    let target = { state: 'loaded', chatId: 'a' }, nonce = 0;
    const fence = new AbortController();
    const snapshot = { chatId: 'a', scopeId: 'scope-a', token: 'a'.repeat(64),
        revisions: { global: 1, config: 2, map: 3, scheduler: 4 },
        sites: [{ id: 'LOC:1', label: 'Ward', current: true, bookRevision: 1 },
            { id: 'WI:2', label: 'Harbor', current: false, bookRevision: 2 }],
        selectedIds: [], intervals: {}, nextDueBySite: {}, policy: { mapEvolutionIntervalHours: 8 } };
    const inspect = vi.fn(async () => structuredClone(snapshot));
    const acknowledge = input => {
        const next = structuredClone(snapshot);
        for (const operation of input.operations) {
            if (operation.type === 'select') { next.selectedIds = operation.ids; next.revisions.map++; }
            else if (operation.type === 'next-tick') {
                next.nextDueBySite = operation.minutes === -1 ? {} : Object.fromEntries(next.sites
                    .filter(site => next.intervals[site.id] !== 0).map(site => [site.id, operation.minutes]));
                next.revisions.scheduler++;
            }
            else {
                if (operation.hours === null) delete next.intervals[operation.id]; else next.intervals[operation.id] = operation.hours;
                next.revisions.scheduler++;
            }
        }
        next.token = 'b'.repeat(64);
        Object.assign(snapshot, next);
        return { ok: true, chatId: 'a', mutationId: input.mutationId, inspection: next };
    };
    const commit = vi.fn(async input => acknowledge(input));
    const options = { identity: () => target, signal: () => fence.signal, inspect, commit, mutationId: () => `site-${++nonce}` };
    return { editor: await openEvolutionSiteEditor(options), options, snapshot, inspect, commit, acknowledge, fence,
        navigate() { target = { state: 'loaded', chatId: 'b' }; } };
}

describe('captured Evolution site intents', () => {
    it('schedules midnight for eligible sites and retries the captured intent without rebasing', async () => {
        const f = await fixture(); f.commit.mockRejectedValueOnce(new Error('lost acknowledgement'));
        await expect(f.editor.nextTick(0)).rejects.toThrow('lost acknowledgement');
        await expect(f.editor.nextTick(10)).rejects.toThrow('pending site edit');
        await f.editor.nextTick(0);
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
        expect(f.editor.view.nextDueBySite).toEqual({ 'LOC:1': 0, 'WI:2': 0 });
        await f.editor.nextTick(-1); expect(f.editor.view.nextDueBySite).toEqual({});
    });
    it('rejects a fabricated next-tick acknowledgement without consuming the pending intent', async () => {
        const f = await fixture(); f.commit.mockImplementationOnce(input => ({ ...f.acknowledge(input),
            inspection: { ...f.snapshot, nextDueBySite: {} } }));
        await expect(f.editor.nextTick(15)).rejects.toThrow('requested preference'); expect(f.editor.pending).toBe(true);
    });
    it('sends only inspected IDs/revisions and adopts acknowledged selection', async () => {
        const f = await fixture();
        await f.editor.selectMode('all');
        expect(f.commit).toHaveBeenCalledExactlyOnceWith({ chatId: 'a', scopeId: 'scope-a', inspectionToken: 'a'.repeat(64),
            expectedRevisions: { global: 1, config: 2, map: 3, scheduler: 4 }, mutationId: 'site-1',
            operations: [{ type: 'select', ids: ['LOC:1', 'WI:2'] }] });
        expect(f.editor.view.selectedIds).toEqual(['LOC:1', 'WI:2']);
        await f.editor.selectMode('current'); expect(f.editor.view.selectedIds).toEqual(['LOC:1']);
        await f.editor.selectMode('none'); expect(f.editor.view.selectedIds).toEqual([]);
    });
    it('does not publish selection before acknowledgement and blocks overlap with a different action', async () => {
        const f = await fixture(); let finish;
        f.commit.mockImplementationOnce(input => new Promise(resolve => { finish = () => resolve(f.acknowledge(input)); }));
        const pending = f.editor.selectMode('all');
        expect(f.editor.view.selectedIds).toEqual([]); expect(f.editor.pending).toBe(true);
        await expect(f.editor.interval('LOC:1', 2)).rejects.toThrow('pending site edit');
        const same = f.editor.selectMode('all'); expect(f.commit).toHaveBeenCalledOnce();
        finish(); await Promise.all([pending, same]); expect(f.editor.pending).toBe(false);
    });
    it('retains an exact uncertain request without rebasing or regenerating its mutation ID', async () => {
        const f = await fixture(); f.commit.mockRejectedValueOnce(new Error('lost acknowledgement'));
        await expect(f.editor.selectMode('all')).rejects.toThrow('lost acknowledgement');
        expect(f.editor.view.selectedIds).toEqual([]);
        await f.editor.selectMode('all');
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]); expect(f.editor.pending).toBe(false);
    });
    it('isolates request and returned view objects from mutation by callers', async () => {
        const f = await fixture();
        const detached = f.editor.view; detached.revisions.map = 99; detached.sites.length = 0;
        f.commit.mockImplementationOnce(input => { input.expectedRevisions.map = 99; throw new Error('mutated transport'); });
        await expect(f.editor.selectMode('all')).rejects.toThrow('mutated transport');
        await f.editor.selectMode('all');
        expect(f.commit.mock.calls[1][0].expectedRevisions.map).toBe(3);
        expect(f.editor.view.sites).toHaveLength(2);
    });
    it('sets zero to skip and null to inherit without changing selection or another interval', async () => {
        const f = await fixture(); f.snapshot.intervals['WI:2'] = 12;
        await f.editor.interval('LOC:1', 0); expect(f.editor.view.intervals).toEqual({ 'LOC:1': 0, 'WI:2': 12 });
        await f.editor.interval('LOC:1', null); expect(f.editor.view.intervals).toEqual({ 'WI:2': 12 });
        expect(f.editor.view.selectedIds).toEqual([]);
    });
    it('rejects foreign, duplicate and malformed IDs, invalid intervals and unknown modes before dispatch', async () => {
        const f = await fixture();
        for (const ids of [['Ward'], ['LOC:9'], ['LOC:1', 'LOC:1']]) expect(() => f.editor.select(ids)).toThrow();
        for (const hours of [-1, 169, 1.5, undefined, '2']) expect(() => f.editor.interval('LOC:1', hours)).toThrow();
        expect(() => f.editor.interval('LOC:9', 1)).toThrow(); expect(() => f.editor.selectMode('other')).toThrow();
        expect(f.commit).not.toHaveBeenCalled();
    });
    it('rejects a missing current site rather than clearing the selection', async () => {
        const f = await fixture(); f.snapshot.sites.forEach(site => { site.current = false; });
        const editor = await openEvolutionSiteEditor(f.options);
        expect(() => editor.selectMode('current')).toThrow('not inside'); expect(f.commit).not.toHaveBeenCalled();
    });
    it('does not write even a no-op after navigation or same-chat view abort', async () => {
        const f = await fixture(); f.navigate(); await expect(f.editor.select([])).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        const g = await fixture(); g.fence.abort(); await expect(g.editor.interval('LOC:1', 1)).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.commit).not.toHaveBeenCalled(); expect(g.commit).not.toHaveBeenCalled();
    });
    it('suppresses publication of a committed reply or transport error after navigation', async () => {
        for (const fail of [false, true]) {
            const f = await fixture(); let finish;
            f.commit.mockImplementationOnce(input => new Promise((resolve, reject) => {
                finish = () => fail ? reject(new Error('late failure')) : resolve(f.acknowledge(input));
            }));
            const pending = f.editor.selectMode('all'); f.navigate(); finish();
            await expect(pending).resolves.toEqual({ ok: false, detached: true }); expect(f.editor.view.selectedIds).toEqual([]);
        }
    });
    it('rejects invalid acknowledgements and retains the original request for review/retry', async () => {
        for (const response of [null, { ok: true, chatId: 'b', mutationId: 'site-1' }]) {
            const f = await fixture(); f.commit.mockResolvedValueOnce(response);
            await expect(f.editor.selectMode('all')).rejects.toThrow('acknowledgement'); expect(f.editor.pending).toBe(true);
        }
        const f = await fixture(); f.commit.mockImplementationOnce(input => ({ ...f.acknowledge(input), inspection: { ...f.snapshot, selectedIds: [] } }));
        await expect(f.editor.selectMode('all')).rejects.toThrow('requested preference'); expect(f.editor.view.selectedIds).toEqual([]);
    });
    it('rejects malformed or detached inspections without constructing an editable campaign', async () => {
        const f = await fixture(); f.inspect.mockResolvedValueOnce({ ...f.snapshot, chatId: 'b' });
        await expect(openEvolutionSiteEditor(f.options)).rejects.toThrow('inspection');
        f.inspect.mockImplementationOnce(async () => { f.fence.abort(); return f.snapshot; });
        await expect(openEvolutionSiteEditor(f.options)).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    });
});

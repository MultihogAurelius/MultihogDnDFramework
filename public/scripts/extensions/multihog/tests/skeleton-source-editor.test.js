import { describe, expect, it, vi } from 'vitest';
import { openSkeletonSourceEditor } from '../../../multihog/skeleton-source-editor.js';
import { bindSkeletonSourceControls } from '../../../multihog/skeleton-source-controls.js';

function fixture() {
    let target = { state: 'loaded', chatId: 'a' }, nonce = 0;
    const fence = new AbortController(), receipts = new Map();
    const view = { chatId: 'a', scopeId: 'scope-a', mapRevision: 3, configRevision: 2, chatRevision: 4, scopeRevision: 5, token: 'a'.repeat(64),
        books: [{ id: 10, name: '<b>Not markup</b>', revision: 1 }, { id: 11, name: 'Other', revision: 2 }],
        selectedBookIds: [], selectionValid: true, policy: { useExisting: true, useLorebooks: false, lorebookOnly: false } };
    const inspect = vi.fn(async () => structuredClone(view));
    const acknowledge = input => {
        if (receipts.has(input.mutationId)) return receipts.get(input.mutationId);
        expect(input.mapRevision).toBe(view.mapRevision);
        for (const operation of input.operations) {
            if (operation.type === 'select') { view.selectedBookIds = [...operation.bookIds]; view.selectionValid = true; }
            else { view.policy[operation.key] = operation.value; if (operation.key === 'useLorebooks' && !operation.value) view.policy.lorebookOnly = false; }
        }
        view.mapRevision++; view.token = 'b'.repeat(64);
        const { books: _books, ...inspection } = structuredClone(view);
        const result = { ok: true, chatId: 'a', mutationId: input.mutationId, inspection }; receipts.set(input.mutationId, result); return result;
    };
    const commit = vi.fn(async input => acknowledge(input));
    const options = { identity: () => target, signal: () => fence.signal, inspect, commit, mutationId: () => `source-${++nonce}` };
    return { view, inspect, commit, acknowledge, receipts, options, fence, open: () => openSkeletonSourceEditor(options),
        navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}

describe('captured Skeleton source editor', () => {
    it('sends inspected immutable IDs and reconstructs compact acknowledgements without catalog receipts', async () => {
        const f = fixture(), editor = await f.open(); await editor.select([10]);
        expect(f.commit.mock.calls[0][0]).toEqual({ chatId: 'a', scopeId: 'scope-a', mapRevision: 3, configRevision: 2,
            inspectionToken: 'a'.repeat(64), mutationId: 'source-1', operations: [{ type: 'select', bookIds: [10] }] });
        expect(editor.view.selectedBookIds).toEqual([10]); expect(editor.view.books).toEqual(f.view.books);
        await editor.policy('useLorebooks', true); expect(editor.view.policy.useLorebooks).toBe(true);
    });
    it('retains the exact lost-ack envelope and refuses a different pending action', async () => {
        const f = fixture(), editor = await f.open(); f.commit.mockImplementationOnce(async input => { f.acknowledge(input); throw new Error('lost source ack'); });
        await expect(editor.select([10])).rejects.toThrow('lost source ack'); expect(editor.view.selectedBookIds).toEqual([]);
        await expect(editor.policy('useLorebooks', true)).rejects.toThrow('pending source change');
        await editor.select([10]); expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]); expect(f.receipts.size).toBe(1);
    });
    it('keeps UI state unchanged until acknowledgement and singleflights identical requests', async () => {
        const f = fixture(), editor = await f.open(); let finish;
        f.commit.mockImplementationOnce(input => new Promise(resolve => { finish = () => resolve(f.acknowledge(input)); }));
        const one = editor.select([10]), two = editor.select([10]); expect(f.commit).toHaveBeenCalledOnce(); expect(editor.view.selectedBookIds).toEqual([]);
        finish(); await Promise.all([one, two]); expect(editor.pending).toBe(false);
    });
    it('rejects foreign/name/duplicate choices and invalid policies before dispatch', async () => {
        const f = fixture(), editor = await f.open();
        for (const ids of [['Other'], [12], [10, 10]]) expect(() => editor.select(ids)).toThrow();
        expect(() => editor.policy('unknown', true)).toThrow(); expect(() => editor.policy('useExisting', 'true')).toThrow();
        await editor.select([]); await editor.policy('useExisting', true); expect(f.commit).not.toHaveBeenCalled();
    });
    it('keeps invalid old choices visible as invalid until an explicit selection is acknowledged', async () => {
        const f = fixture(); f.view.selectionValid = false;
        const editor = await f.open(); await editor.select([]); expect(f.commit).toHaveBeenCalledOnce(); expect(editor.view.selectionValid).toBe(true);
    });
    it('acknowledges the dependent only-mode clearing and rejects a response that leaves it enabled', async () => {
        const f = fixture(); f.view.policy.useLorebooks = true; f.view.policy.lorebookOnly = true;
        const editor = await f.open(); await editor.policy('useLorebooks', false);
        expect(editor.view.policy).toMatchObject({ useLorebooks: false, lorebookOnly: false });
        const g = fixture(); g.view.policy.useLorebooks = true; g.view.policy.lorebookOnly = true;
        const invalid = await g.open(); g.commit.mockImplementationOnce(input => {
            const result = g.acknowledge(input); result.inspection.policy.lorebookOnly = true; return result;
        });
        await expect(invalid.policy('useLorebooks', false)).rejects.toThrow('requested choice');
    });
    it('fences navigation including no-ops, inspection and late responses', async () => {
        const f = fixture(), editor = await f.open(); f.navigate(); expect(() => editor.select([])).toThrow('campaign changed'); expect(f.commit).not.toHaveBeenCalled();
        const g = fixture(); g.inspect.mockImplementationOnce(async () => { g.navigate(); return g.view; }); await expect(g.open()).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        const h = fixture(), late = await h.open(); let finish;
        h.commit.mockImplementationOnce(input => new Promise(resolve => { finish = () => resolve(h.acknowledge(input)); }));
        const pending = late.select([10]); h.navigate(); finish(); await expect(pending).resolves.toEqual({ ok: false, detached: true }); expect(late.view.selectedBookIds).toEqual([]);
    });
    it('rejects malformed or wrong-scope acknowledgements and does not publish incomplete choices', async () => {
        for (const response of [null, { ok: true, chatId: 'b', mutationId: 'source-1' }]) {
            const f = fixture(), editor = await f.open(); f.commit.mockResolvedValueOnce(response);
            await expect(editor.select([10])).rejects.toThrow('acknowledgement'); expect(editor.pending).toBe(true);
        }
        const f = fixture(), editor = await f.open(); f.commit.mockImplementationOnce(input => ({ ...f.acknowledge(input), inspection: { ...f.receipts.get(input.mutationId).inspection, selectedBookIds: [] } }));
        await expect(editor.select([10])).rejects.toThrow('requested choice'); expect(editor.view.selectedBookIds).toEqual([]);
    });
});

class Element extends EventTarget {
    children = []; style = {}; checked = false; disabled = false; textContent = '';
    constructor(tag, document) { super(); this.tag = tag; this.ownerDocument = document; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    querySelectorAll(tag) { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
}
function controls(f) {
    const document = { createElement: tag => new Element(tag, document) }, nodes = new Map();
    for (const suffix of ['lorebook_list', 'use_existing', 'use_lorebooks', 'lorebook_only', 'lorebook_refresh', 'lorebook_filter_group', 'counts']) {
        nodes.set('#rpg_world_progression_skeleton_' + suffix, document.createElement('div'));
    }
    nodes.get('#rpg_world_progression_skeleton_counts').append(document.createElement('input'));
    const root = { querySelector: id => nodes.get(id) }, report = vi.fn();
    const binding = bindSkeletonSourceControls(root, { open: f.open, identity: f.options.identity, signal: f.options.signal, report });
    return { root, nodes, binding, report, get: suffix => nodes.get('#rpg_world_progression_skeleton_' + suffix) };
}
describe('view-owned Skeleton source controls', () => {
    it('renders metadata as text and publishes source policy only after acknowledgement', async () => {
        const f = fixture(), ui = controls(f); await ui.binding.refresh();
        const list = ui.get('lorebook_list'); expect(list.children[2].children[1].textContent).toBe('<b>Not markup</b>');
        const toggle = ui.get('use_lorebooks'); let finish;
        f.commit.mockImplementationOnce(input => new Promise(resolve => { finish = () => resolve(f.acknowledge(input)); }));
        toggle.checked = true; toggle.dispatchEvent(new Event('change')); expect(ui.get('lorebook_filter_group').style.display).toBe('none');
        finish(); await vi.waitFor(() => expect(ui.get('lorebook_filter_group').style.display).toBe('')); expect(ui.report).not.toHaveBeenCalled();
    });
    it('reports failure once, renders the old choice, and lets the same action retry its receipt', async () => {
        const f = fixture(), ui = controls(f); await ui.binding.refresh(); f.commit.mockRejectedValueOnce(new Error('source failed'));
        const toggle = ui.get('use_lorebooks'); toggle.checked = true; toggle.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(ui.report).toHaveBeenCalledOnce()); expect(toggle.checked).toBe(false);
        toggle.checked = true; toggle.dispatchEvent(new Event('change')); await vi.waitFor(() => expect(toggle.disabled).toBe(false));
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]);
    });
    it('does not let a detached row or a delayed metadata read target a new chat', async () => {
        const f = fixture(), ui = controls(f); await ui.binding.refresh(); const old = ui.get('lorebook_list').children[2].children[0];
        f.navigate(); old.checked = true; old.dispatchEvent(new Event('change')); expect(f.commit).not.toHaveBeenCalled();
        const g = fixture(), other = controls(g); let finish;
        g.inspect.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(g.view); }));
        const read = other.binding.refresh(); g.navigate(); finish(); await read;
        expect(other.get('use_lorebooks').disabled).toBe(true); expect(other.report).not.toHaveBeenCalled();
    });
    it('keeps read failures unavailable rather than showing an empty valid catalog', async () => {
        const f = fixture(), ui = controls(f); f.inspect.mockRejectedValueOnce(new Error('read failed')); await ui.binding.refresh();
        expect(ui.get('lorebook_list').children[0].textContent).toContain('unavailable'); expect(ui.get('use_lorebooks').disabled).toBe(true);
        expect(ui.report).toHaveBeenCalledOnce(); ui.binding.dispose();
    });
});

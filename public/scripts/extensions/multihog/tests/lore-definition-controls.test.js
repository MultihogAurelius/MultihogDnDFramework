import { expect, it, vi } from 'vitest';
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn(), flushStateSaves: vi.fn(), commitLoreDefinitionValue: vi.fn(), registerStateSaveDrain: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn(), getChatViewSignal: vi.fn() }));
import { mountLoreDefinitionControls } from '../../../multihog/lore-definition-controls.js';

class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.events = {}; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    after(element) { this.following = element; }
    addEventListener(type, action) { this.events[type] = action; }
    querySelectorAll() { return this.children.flatMap(child => [...(['input', 'textarea', 'button'].includes(child.tag) ? [child] : []), ...child.querySelectorAll()]); }
}
function fixture() {
    const doc = { createElement: tag => new Element(tag) }, stock = new Element('div'), custom = new Element('div'), add = new Element('button');
    const panel = { ownerDocument: doc, isConnected: true, querySelector: selector => ({ '#rt-agent-stock-modules-list': stock,
        '#rt-agent-custom-tags-list': custom, '#rt-agent-add-custom-tag': add })[selector] };
    let view = { revision: 3, values: { routerModules: {}, routerCustomTags: [{ tag: 'SHIPS', instruction: '<literal>', format: 'Name | Keywords' }] } };
    const read = vi.fn(() => structuredClone(view)), editor = { submit: vi.fn(), isBusy: () => false, hasPending: vi.fn(() => false) }, report = vi.fn();
    const owner = mountLoreDefinitionControls(panel, { read, editor, report, buildSlotBar: () => new Element('div') });
    return { stock, custom, add, read, editor, report, owner, replace: next => { view = next; } };
}
it('keeps the rendered collection until an acknowledged rename and uses code plus inspected revision, never an index', async () => {
    const f = fixture(); let release;
    f.editor.submit.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const before = f.custom.children[0], input = before.children[0].children[0];
    input.value = 'vessels'; input.events.change();
    expect(f.editor.submit).toHaveBeenCalledWith({ type: 'custom-set', id: 'SHIPS', field: 'tag', value: 'VESSELS' }, 3);
    expect(f.custom.children[0]).toBe(before); expect(input.disabled).toBe(true);
    f.replace({ revision: 4, values: { routerCustomTags: [{ tag: 'VESSELS' }] } }); release({ revision: 4 });
    await vi.waitFor(() => expect(f.custom.children[0]).not.toBe(before));
    expect(f.custom.children[0].children[0].children[0].value).toBe('VESSELS');
});
it('a failed uncertain deletion retains the row and exposes an exact retry instead of accepting another edit', async () => {
    const f = fixture(), before = f.custom.children[0];
    f.editor.hasPending.mockReturnValue(true); f.editor.submit.mockRejectedValue(new Error('Lost acknowledgement'));
    before.children[0].children[2].events.click();
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
    expect(f.custom.children[0]).toBe(before); expect(f.custom.following.hidden).toBe(false);
    expect(f.add.disabled).toBe(true); f.custom.following.events.click();
    await vi.waitFor(() => expect(f.editor.submit).toHaveBeenCalledTimes(2));
    expect(f.editor.submit.mock.calls[1]).toEqual(f.editor.submit.mock.calls[0]);
});
it('renders literal custom text, stock category labels, and no writable world category', () => {
    const f = fixture();
    expect(f.stock.children.map(row => row.children[0].children[1].textContent)).toEqual(['NPCs (NPC)', 'Locations (LOC)', 'Factions (FAC)', 'Quests (QUEST)', 'Events (EVENT)']);
    expect(f.custom.children[0].children[2].value).toBe('<literal>');
});
it('a late lifecycle refresh cannot replace local typing before its change event and acknowledgement', async () => {
    const f = fixture(), before = f.custom.children[0], input = before.children[2];
    input.value = 'Local typing'; f.custom.events.input(); f.owner.refresh();
    expect(f.custom.children[0]).toBe(before); expect(input.value).toBe('Local typing');
    f.editor.submit.mockResolvedValue({ revision: 4 });
    f.replace({ revision: 4, values: { routerCustomTags: [{ tag: 'SHIPS', instruction: 'Local typing' }] } });
    input.events.change();
    await vi.waitFor(() => expect(f.custom.children[0]).not.toBe(before));
    expect(f.custom.children[0].children[2].value).toBe('Local typing');
});

import { expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { CONFIRM: 3 } }));
import { showNpcCardSettings } from '../../../multihog/npc-card-settings.js';
import { NPC_CARD_DEFAULTS } from '../../../multihog/npc-card-preferences.js';
class Node extends EventTarget { children = []; style = {}; append(...nodes) { this.children.push(...nodes); } }
function fixture() {
    let current = true, pending = null;
    const root = { createElement: () => new Node() }, editor = { preferences: NPC_CARD_DEFAULTS, isCurrent: () => current,
        get pending() { return pending; }, save: vi.fn(async values => { pending = { ...values }; return { ok: true }; }) };
    const create = vi.fn(async () => editor), popup = vi.fn(async () => true), onSaved = vi.fn(async () => {}), notify = vi.fn();
    return { root, editor, create, popup, onSaved, notify, options: { root, create, popup, onSaved, notify },
        pending(values) { pending = values; }, navigate() { current = false; } };
}
it('captures modal draft values and does not notify or render before acknowledgement', async () => {
    const f = fixture(); let finish;
    f.popup.mockImplementation(async body => { body.children.find(row => row.children?.[0]?.textContent === 'Major NPC Total Word Target').children[1].value = '350'; return true; });
    f.editor.save.mockImplementation(values => { f.pending(values); return new Promise(resolve => { finish = resolve; }); });
    const task = showNpcCardSettings(f.options); await vi.waitFor(() => expect(f.editor.save).toHaveBeenCalledOnce());
    expect(f.editor.save.mock.calls[0][0]).toMatchObject({ npcMajorWords: 350 }); expect(f.onSaved).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    finish({ ok: true }); await task; expect(f.notify).toHaveBeenCalledOnce();
});
it('retries the retained editor and exact choice before opening another modal after failure', async () => {
    const f = fixture(); f.editor.save.mockImplementationOnce(async values => { f.pending(values); throw new Error('lost acknowledgement'); });
    await expect(showNpcCardSettings(f.options)).rejects.toThrow('lost acknowledgement'); expect(f.notify).not.toHaveBeenCalled();
    await showNpcCardSettings(f.options); expect(f.create).toHaveBeenCalledOnce(); expect(f.popup).toHaveBeenCalledOnce();
    expect(f.editor.save.mock.calls[1]).toEqual(f.editor.save.mock.calls[0]); expect(f.notify).toHaveBeenCalledOnce();
});
it('cancelled and detached popup results cannot write to another campaign', async () => {
    const cancelled = fixture(); cancelled.popup.mockResolvedValue(false); expect(await showNpcCardSettings(cancelled.options)).toEqual({ cancelled: true }); expect(cancelled.editor.save).not.toHaveBeenCalled();
    const detached = fixture(); detached.popup.mockImplementation(async () => { detached.navigate(); return true; });
    expect(await showNpcCardSettings(detached.options)).toEqual({ detached: true }); expect(detached.editor.save).not.toHaveBeenCalled();
});

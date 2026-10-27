import { expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { CONFIRM: 3 } }));
import { showLocationDisplaySettings } from '../../../multihog/location-display-settings.js';
class Node { children = []; append(...nodes) { this.children.push(...nodes); } }
function fixture() {
    let chatId = 'a'; const fence = new AbortController();
    const root = { createElement: () => new Node(), createTextNode: text => ({ textContent: text }) };
    const commit = vi.fn(async () => {}), notify = vi.fn(), onSaved = vi.fn(async () => {}), popup = vi.fn(async () => true);
    const options = { root, identity: () => ({ chatId, state: 'loaded' }), signal: () => fence.signal,
        read: () => ({ scopeId: 'current', value: { locationImages: true } }), flush: async () => {}, commit, notify, onSaved, popup };
    return { options, commit, notify, onSaved, popup, navigate() { chatId = 'b'; fence.abort(); } };
}
it('submits only the captured choice and waits for acknowledgement before rendering or success', async () => {
    const f = fixture(); let finish; f.commit.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    f.popup.mockImplementation(async body => { body.children[1].children[0].checked = false; return true; });
    const task = showLocationDisplaySettings(f.options); await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce());
    expect(f.commit).toHaveBeenCalledWith({ key: 'locationImages', value: false }, expect.objectContaining({ chatId: 'a' }));
    expect(f.notify).not.toHaveBeenCalled(); expect(f.onSaved).not.toHaveBeenCalled(); finish();
    expect(await task).toEqual({ ok: true }); expect(f.notify).toHaveBeenCalledOnce();
});
it('cancels without writes and refuses a popup result after navigation', async () => {
    const f = fixture(); f.popup.mockResolvedValueOnce(false);
    expect(await showLocationDisplaySettings(f.options)).toEqual({ cancelled: true }); expect(f.commit).not.toHaveBeenCalled();
    f.popup.mockImplementation(async () => { f.navigate(); return true; });
    expect(await showLocationDisplaySettings(f.options)).toEqual({ detached: true }); expect(f.commit).not.toHaveBeenCalled();
});
it('propagates a failed write without displaying success or refreshing a claimed result', async () => {
    const f = fixture(); f.commit.mockRejectedValue(new Error('conflict'));
    await expect(showLocationDisplaySettings(f.options)).rejects.toThrow('conflict');
    expect(f.notify).not.toHaveBeenCalled(); expect(f.onSaved).not.toHaveBeenCalled();
});

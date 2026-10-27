import { describe, it, expect, vi } from 'vitest';
import { bindPortraitPromptLibrary } from '../../../multihog/portrait-prompt-library.js';
class Node extends EventTarget {
    children = []; style = {}; disabled = false;
    appendChild(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    click() { this.dispatchEvent(new Event('click')); }
}
function fixture() {
    let chatId = 'chat-a'; const fence = new AbortController();
    const list = new Node(), save = new Node(), container = new Node();
    const nodes = new Map([['#rpg_portrait_prompt_presets_list', list], ['#rpg_portrait_prompt_preset_save_btn', save], ['#rpg_portrait_prompt_presets_container', container]]);
    const root = { querySelector: selector => nodes.get(selector), createElement: () => new Node() };
    const state = { savedPortraitPromptPresets: { '<Custom>': { npcSystemPrompt: 'Secret prompt body' } }, activePortraitPromptPresetId: '' };
    const read = vi.fn(() => ({ value: state })), commit = vi.fn(async () => {}), notify = vi.fn(), report = vi.fn(), flush = vi.fn(async () => {});
    const askName = vi.fn(() => 'New style'), confirm = vi.fn(() => true), refreshControls = vi.fn();
    const options = { identity: () => ({ chatId, state: 'loaded' }), signal: () => fence.signal, read, commit, notify, report, flush, askName, confirm, refreshControls };
    const owner = bindPortraitPromptLibrary(root, options);
    return { root, list, save, state, commit, notify, report, flush, askName, confirm, refreshControls, owner,
        navigate() { chatId = 'chat-b'; fence.abort(); } };
}
describe('portrait prompt library controller', () => {
    it('renders labels only and waits for acknowledged load before reporting success', async () => {
        const f = fixture(); let finish; f.commit.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const row = f.list.children.find(node => node.children?.[0]?.textContent === '<Custom>');
        expect(row.children[0].innerHTML).toBeUndefined();
        row.children[0].click(); expect(f.commit).toHaveBeenCalledWith({ type: 'load', name: '<Custom>' }, expect.objectContaining({ chatId: 'chat-a', root: f.root }));
        expect(f.notify).not.toHaveBeenCalled(); expect(f.save.disabled).toBe(true);
        finish(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
        expect(f.refreshControls).toHaveBeenCalledOnce(); expect(f.save.disabled).toBe(false);
    });
    it('reports failure without a success toast, then permits retry', async () => {
        const f = fixture(); f.commit.mockRejectedValueOnce(new Error('failed save'));
        f.save.click(); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
        expect(f.notify).not.toHaveBeenCalled(); f.save.click(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce());
        expect(f.commit.mock.calls[1][0]).toEqual(f.commit.mock.calls[0][0]);
    });
    it('drains typing before save and suppresses writes and success after navigation', async () => {
        const f = fixture(); let finish; f.flush.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        f.save.click(); expect(f.commit).not.toHaveBeenCalled(); f.navigate(); finish();
        await vi.waitFor(() => expect(f.save.disabled).toBe(false)); expect(f.commit).not.toHaveBeenCalled(); expect(f.notify).not.toHaveBeenCalled();
    });
    it('honors cancellation and explicit overwrite confirmation, and removes listeners on disposal', async () => {
        const f = fixture(); f.askName.mockReturnValue('<Custom>'); f.confirm.mockReturnValue(false);
        f.save.click(); await vi.waitFor(() => expect(f.save.disabled).toBe(false)); expect(f.commit).not.toHaveBeenCalled();
        f.confirm.mockReturnValue(true); f.save.click(); await vi.waitFor(() => expect(f.commit).toHaveBeenCalledOnce());
        expect(f.commit.mock.calls[0][0]).toEqual({ type: 'save', name: '<Custom>', overwrite: true });
        await vi.waitFor(() => expect(f.save.disabled).toBe(false)); f.owner.dispose(); f.save.click(); expect(f.commit).toHaveBeenCalledOnce();
    });
});

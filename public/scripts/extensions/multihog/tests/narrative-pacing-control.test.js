import { expect, it, vi } from 'vitest';
import { bindNarrativePacing } from '../../../multihog/narrative-pacing-control.js';
import { renderGeneralConfiguration } from '../../../multihog/general-configuration-contract.js';

class Radio extends EventTarget { disabled = false; checked = false; constructor(value) { super(); this.value = value; } }
function fixture() {
    const nodes = ['normal', 'shorter_outputs', 'high_agency', 'downtime'].map(value => new Radio(value));
    let mode = 'normal', target = { state: 'loaded', chatId: 'a' };
    const fence = new AbortController(), root = { isConnected: true, querySelectorAll: () => nodes }, report = vi.fn();
    const read = vi.fn(() => ({ scopeId: target.chatId, value: { narrativePacing: mode } }));
    const commit = vi.fn(async (_component, values) => { mode = values.narrativePacing; });
    const options = { identity: () => target, signal: () => fence.signal, read, commit, report };
    bindNarrativePacing(root, options);
    return { nodes, root, options, commit, read, report, fence, navigate() { target = { state: 'loaded', chatId: 'b' }; fence.abort(); } };
}
it('onboarding pacing waits for acknowledgement and targets only its captured campaign', async () => {
    const f = fixture(), apply = f.commit.getMockImplementation(); let finish;
    f.commit.mockImplementation((...args) => new Promise(resolve => { finish = () => resolve(apply(...args)); }));
    f.nodes[2].checked = true; f.nodes[2].dispatchEvent(new Event('change'));
    expect(f.nodes[0].checked).toBe(true); expect(f.nodes.every(node => node.disabled)).toBe(true);
    expect(f.commit).toHaveBeenCalledWith('campaign-config', { narrativePacing: 'high_agency' }, { chatId: 'a', signal: f.fence.signal });
    finish(); await vi.waitFor(() => expect(f.nodes[2].disabled).toBe(false)); expect(f.nodes[2].checked).toBe(true);
    f.navigate(); f.nodes[3].checked = true; f.nodes[3].dispatchEvent(new Event('change')); expect(f.commit).toHaveBeenCalledOnce();
});
it('failed pacing saves restore canonical controls and report failure without another writer', async () => {
    const f = fixture(); f.commit.mockRejectedValueOnce(new Error('offline'));
    f.nodes[1].checked = true; f.nodes[1].dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.nodes[0].checked).toBe(true);
    expect(bindNarrativePacing(f.root, f.options)).toBeTruthy();
    f.nodes[1].checked = true; f.nodes[1].dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.commit).toHaveBeenCalledTimes(2));
});
it('detached controls and a failed initial read cannot dispatch', () => {
    const f = fixture(); f.root.isConnected = false; f.nodes[1].checked = true; f.nodes[1].dispatchEvent(new Event('change'));
    expect(f.commit).not.toHaveBeenCalled();
    const nodes = [new Radio('normal')], report = vi.fn();
    expect(bindNarrativePacing({ querySelectorAll: () => nodes }, { ...f.options, read: () => { throw new Error('unavailable'); }, report })).toBeNull();
    expect(nodes[0].disabled).toBe(true); expect(report).toHaveBeenCalledOnce();
});
it('general display rendering uses supplied committed values and paints all detached Agent targets', () => {
    const style = () => ({ setProperty: vi.fn() });
    const tracker = { style: style() }, agents = [{ style: style() }, { style: style() }], label = {}, narrator = { style: {} };
    renderGeneralConfiguration({ querySelector: selector => ({ '#rpg_tracker_font_size_val': label, '#rpg_narrator_config_block': narrator })[selector],
        querySelectorAll: selector => selector === '#rpg-tracker-panel' ? [tracker] : selector === '#rpg-tracker-agent' ? agents : [] },
    { fontSize: 22, agentFontSize: 18, customSysprompt: true });
    expect(label.textContent).toBe('22px'); expect(narrator.style.display).toBe('none');
    expect(tracker.style.setProperty).toHaveBeenCalledWith('--rt-base-size', '22px');
    for (const agent of agents) expect(agent.style.setProperty).toHaveBeenCalledWith('--rt-base-size', '18px');
});

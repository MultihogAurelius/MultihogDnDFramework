import { expect, it, vi } from 'vitest';
import { bindOnboardingRng } from '../../../multihog/rng-mode-control.js';
import { RNG_DEFAULTS, rngConfigurationChange } from '../../../multihog/rng-configuration-contract.js';
class Radio extends EventTarget { checked = false; disabled = false; constructor(value) { super(); this.value = value; } }
it('onboarding RNG waits for its shared owner, reports failure and cannot target another chat', async () => {
    const nodes = ['hybrid', 'legacy', 'none'].map(value => new Radio(value)), fence = new AbortController(), report = vi.fn();
    let values = { ...RNG_DEFAULTS }, target = 'a', finish;
    const commit = vi.fn(intent => new Promise(resolve => { finish = () => { values = rngConfigurationChange(values, intent); resolve(); }; }));
    const root = { isConnected: true, querySelectorAll: () => nodes };
    const options = { identity: () => ({ state: 'loaded', chatId: target }), signal: () => fence.signal,
        read: () => ({ scopeId: target, value: values }), commit, report };
    expect(bindOnboardingRng(root, options)).toBeTruthy(); expect(nodes[1].checked).toBe(true);
    nodes[0].checked = true; nodes[0].dispatchEvent(new Event('change'));
    expect(nodes[1].checked).toBe(true); expect(nodes.every(node => node.disabled)).toBe(true);
    expect(commit).toHaveBeenCalledWith({ type: 'mode', value: 'hybrid' }, { chatId: 'a', signal: fence.signal });
    finish(); await vi.waitFor(() => expect(nodes[0].disabled).toBe(false)); expect(nodes[0].checked).toBe(true);
    commit.mockRejectedValueOnce(new Error('offline')); nodes[2].checked = true; nodes[2].dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce()); expect(nodes[0].checked).toBe(true);
    target = 'b'; fence.abort(); nodes[2].checked = true; nodes[2].dispatchEvent(new Event('change')); expect(commit).toHaveBeenCalledTimes(2);
});

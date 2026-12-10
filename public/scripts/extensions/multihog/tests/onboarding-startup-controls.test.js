import { expect, it, vi } from 'vitest';
import { bindNarrativePacing } from '../../../multihog/narrative-pacing-control.js';
import { bindOnboardingRng } from '../../../multihog/rng-mode-control.js';
import { RNG_DEFAULTS } from '../../../multihog/rng-configuration-contract.js';
class Radio extends EventTarget { disabled = false; checked = false; constructor(value) { super(); this.value = value; } }
for (const [name, bind, choices, values] of [
    ['pacing', bindNarrativePacing, ['normal', 'high_agency'], { narrativePacing: 'normal' }],
    ['RNG', bindOnboardingRng, ['legacy', 'hybrid'], RNG_DEFAULTS],
]) {
    it(`${name} waits for SQLite, then rebinds the same controls from defaults to a campaign`, async () => {
        const nodes = choices.map(value => new Radio(value)), root = { isConnected: true, querySelectorAll: () => nodes };
        let target = { state: 'unloaded', chatId: '' }, fence = new AbortController(), ready = false;
        const commit = vi.fn(async () => {}), report = vi.fn();
        const read = vi.fn(component => {
            if (!ready) throw Object.assign(new Error('State is loading'), { code: 'STATE_NOT_READY' });
            return component === 'global-config' ? { scopeId: 'current', value: { narratorDefaults: values } } : { scopeId: target.chatId, value: values };
        });
        const options = { identity: () => target, signal: () => fence.signal, read, commit, report };
        for (let i = 0; i < 3; i++) expect(bind(root, options)).toBeNull();
        expect(nodes.every(node => node.disabled)).toBe(true); expect(report).not.toHaveBeenCalled();
        nodes[1].checked = true; nodes[1].dispatchEvent(new Event('change')); expect(commit).not.toHaveBeenCalled();
        ready = true; const binding = bind(root, options);
        expect(binding).toBeTruthy(); expect(nodes.every(node => !node.disabled)).toBe(true);
        nodes[1].checked = true; nodes[1].dispatchEvent(new Event('change')); await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
        expect(commit.mock.calls[0].at(-1)).toMatchObject({ chatId: '', signal: fence.signal });
        fence.abort(); target = { state: 'loaded', chatId: 'first' }; fence = new AbortController();
        expect(bind(root, options)).not.toBe(binding);
        nodes[1].checked = true; nodes[1].dispatchEvent(new Event('change')); await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
        expect(commit.mock.calls[1].at(-1)).toMatchObject({ chatId: 'first', signal: fence.signal });
        expect(report).not.toHaveBeenCalled();
    });
    it(`${name} ignores absent controls and expected failed/loading chat states without masking loaded read failures`, () => {
        const report = vi.fn(), read = vi.fn(() => { throw new Error('Corrupt loaded component'); }), commit = vi.fn();
        const fence = new AbortController(), options = { identity: () => ({ state: 'loaded', chatId: 'first' }), signal: () => fence.signal, read, commit, report };
        expect(bind({ querySelectorAll: () => [] }, options)).toBeNull(); expect(read).not.toHaveBeenCalled(); expect(report).not.toHaveBeenCalled();
        for (const state of ['loading', 'failed', 'conflict']) {
            const nodes = choices.map(value => new Radio(value));
            expect(bind({ querySelectorAll: () => nodes }, { ...options, identity: () => ({ state, chatId: 'first' }) })).toBeNull();
            expect(nodes.every(node => node.disabled)).toBe(true);
        }
        expect(report).not.toHaveBeenCalled();
        const nodes = choices.map(value => new Radio(value));
        expect(bind({ querySelectorAll: () => nodes }, options)).toBeNull();
        expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'Corrupt loaded component' }));
        expect(nodes.every(node => node.disabled)).toBe(true); expect(commit).not.toHaveBeenCalled();
    });
}

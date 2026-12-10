import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { commitNativeRngIntent } from './native-agent-configuration.js';
import { RNG_FIELDS, renderOnboardingRng } from './rng-configuration-contract.js';
import { narratorConfigurationComponent, readNarratorConfiguration } from './narrator-defaults.js';
import { holdScheduleControl } from './schedule-status.js';

const bindings = new WeakMap();
export function bindOnboardingRng(root, { identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, commit = commitNativeRngIntent,
    report = error => globalThis.toastr?.error(error.message, 'RNG was not saved') } = {}) {
    const target = identity(), fence = signal(), nodes = [...root.querySelectorAll('input[name="rt_onboarding_rng_mode"]')];
    const previous = bindings.get(root);
    if (previous?.isCurrent() && previous.nodes.length === nodes.length && nodes.every((node, i) => node === previous.nodes[i])) return previous;
    previous?.dispose();
    if (!nodes.length) return null;
    if (!narratorConfigurationComponent(target) || root.isConnected === false || fence.aborted) {
        for (const node of nodes) node.disabled = true;
        return null;
    }
    let disposed = false;
    const current = () => !disposed && !fence.aborted && root.isConnected !== false && identity().state === target.state && identity().chatId === target.chatId;
    const refresh = () => {
        if (!current()) return;
        renderOnboardingRng(root, readNarratorConfiguration(read, target, RNG_FIELDS));
    };
    try { refresh(); for (const node of nodes) node.disabled = false; }
    catch (error) {
        for (const node of nodes) node.disabled = true;
        if (error.code !== 'STATE_NOT_READY') report(error);
        return null;
    }
    const listeners = [];
    for (const node of nodes) {
        const action = async () => {
            if (!current() || !node.checked || node.disabled) return;
            const value = node.value, releases = nodes.map(control => holdScheduleControl(control, fence));
            try {
                refresh();
                await commit({ type: 'mode', value }, { chatId: target.chatId || '', signal: fence });
                refresh();
            } catch (error) {
                if (current()) {
                    try { refresh(); } catch { /* Report the original save failure. */ }
                    report(error);
                }
            } finally { releases.forEach(release => release()); }
        };
        node.addEventListener('change', action); listeners.push(() => node.removeEventListener('change', action));
    }
    const binding = { nodes, isCurrent: current, refresh, dispose: () => { disposed = true; listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, binding); return binding;
}

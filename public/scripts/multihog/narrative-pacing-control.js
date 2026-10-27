import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { commitNativeConfigurationValues } from './native-agent-configuration.js';
import { renderNarrativePacing } from './general-configuration-contract.js';
import { holdScheduleControl } from './schedule-status.js';

const bindings = new WeakMap();
export function bindNarrativePacing(root, { identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, commit = commitNativeConfigurationValues,
    report = error => globalThis.toastr?.error(error.message, 'Pacing was not saved') } = {}) {
    const target = identity(), fence = signal(), nodes = [...root.querySelectorAll('input[name="rt_onboarding_narrative_pacing"]')];
    const previous = bindings.get(root);
    if (previous?.isCurrent() && previous.nodes.length === nodes.length && nodes.every((node, i) => node === previous.nodes[i])) return previous;
    previous?.dispose();
    if (!nodes.length) return null;
    // An unloaded startup view is expected, not a failed user save.
    if (target.state !== 'loaded' || !target.chatId || root.isConnected === false || fence.aborted) {
        for (const node of nodes) node.disabled = true;
        return null;
    }
    let disposed = false;
    const current = () => !disposed && !fence.aborted && root.isConnected !== false && target.state === 'loaded'
        && identity().state === 'loaded' && identity().chatId === target.chatId;
    const refresh = () => {
        if (!current()) return;
        const view = read('campaign-config', { chatId: target.chatId, fields: ['narrativePacing'] });
        if (view.scopeId !== target.chatId) throw new Error('The pacing authority is not loaded.');
        renderNarrativePacing(root, view.value.narrativePacing);
    };
    try {
        refresh();
        for (const node of nodes) node.disabled = false;
    } catch (error) { for (const node of nodes) node.disabled = true; report(error); return null; }
    const listeners = [];
    for (const node of nodes) {
        const action = async () => {
            if (!node.checked || node.disabled || !current()) return;
            const value = node.value, releases = nodes.map(control => holdScheduleControl(control, fence));
            try {
                refresh();
                await commit('campaign-config', { narrativePacing: value }, { chatId: target.chatId, signal: fence });
                refresh();
            } catch (error) {
                if (current()) {
                    let failure = error;
                    try { refresh(); } catch (readError) { failure = readError; }
                    report(failure);
                }
            }
            finally { for (const release of releases) release(); }
        };
        node.addEventListener('change', action); listeners.push(() => node.removeEventListener('change', action));
    }
    const binding = { nodes, isCurrent: current, refresh, dispose: () => { disposed = true; listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, binding); return binding;
}

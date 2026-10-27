import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { commitNativeRngIntent } from './native-agent-configuration.js';
import { RNG_FIELDS, renderOnboardingRng } from './rng-configuration-contract.js';
import { holdScheduleControl } from './schedule-status.js';

const bindings = new WeakMap();
export function bindOnboardingRng(root, { identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, commit = commitNativeRngIntent,
    report = error => globalThis.toastr?.error(error.message, 'RNG was not saved') } = {}) {
    if (bindings.has(root)) return bindings.get(root);
    const target = identity(), fence = signal(), nodes = [...root.querySelectorAll('input[name="rt_onboarding_rng_mode"]')];
    const current = () => !fence.aborted && root.isConnected !== false && identity().state === 'loaded' && identity().chatId === target.chatId;
    const refresh = () => {
        if (!current()) return;
        const view = read('campaign-config', { chatId: target.chatId, fields: RNG_FIELDS });
        if (view.scopeId !== target.chatId) throw new Error('The RNG authority is not loaded.');
        renderOnboardingRng(root, view.value);
    };
    try { if (target.state !== 'loaded' || !target.chatId) throw new Error('A loaded RNG campaign is required.'); refresh(); }
    catch (error) { for (const node of nodes) node.disabled = true; report(error); return null; }
    const listeners = [];
    for (const node of nodes) {
        const action = async () => {
            if (!current() || !node.checked || node.disabled) return;
            const value = node.value, releases = nodes.map(control => holdScheduleControl(control, fence));
            try { refresh(); await commit({ type: 'mode', value }, { chatId: target.chatId, signal: fence }); refresh(); }
            catch (error) { if (current()) { try { refresh(); } catch {} report(error); } }
            finally { releases.forEach(release => release()); }
        };
        node.addEventListener('change', action); listeners.push(() => node.removeEventListener('change', action));
    }
    const binding = { refresh, dispose: () => { listeners.forEach(remove => remove()); bindings.delete(root); } };
    bindings.set(root, binding); return binding;
}

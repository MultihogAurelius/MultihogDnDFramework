import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitRuntimePower } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { renderRuntimeStatus } from './runtime-status.js';

export function createRuntimePowerController({ identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, flush = flushStateSaves, commit = commitRuntimePower,
    mutationId = generateUuid, onSaved = () => {} } = {}) {
    let pending = null, running = null, requested;
    function set(enabled) {
        if (typeof enabled !== 'boolean') return Promise.reject(new TypeError('A boolean power value is required.'));
        if (pending && (pending.request.enabled !== enabled || !pending.current())) {
            return Promise.reject(new Error('Resolve the pending power action or reload before changing its target.'));
        }
        if (running) return requested === enabled ? running : Promise.reject(new Error('A different power action is already pending.'));
        const target = identity(), fence = signal();
        const chatId = target.state === 'loaded' ? target.chatId : '';
        const current = () => !fence.aborted && identity().chatId === target.chatId;
        requested = enabled;
        running = (async () => {
            if (!pending) {
                await flush();
                if (!current()) throw new Error('The power action campaign changed.');
                const view = read('global-config', { fields: ['enabled'] });
                if (view.scopeId !== 'current' || !Number.isSafeInteger(view.revision)) throw new Error('Runtime policy is not loaded.');
                pending = { request: { chatId, enabled, expectedRevision: view.revision, mutationId: mutationId() }, current };
            }
            const result = await commit({ ...pending.request });
            const owner = pending; pending = null;
            if (owner.current()) onSaved(result);
            return result;
        })().finally(() => { running = null; });
        return running;
    }
    return { set, isRunning: () => Boolean(running), pendingEnabled: () => pending?.request.enabled };
}

const bindings = new WeakMap();
/** Native and panel power controls share one target, pending nonce and acknowledgement. */
export function bindRuntimePower(root = globalThis.document, { read = readStateComponent,
    createController = createRuntimePowerController, signal = getChatViewSignal,
    render = () => renderRuntimeStatus(root), report = error => globalThis.toastr?.error(error.message, 'Power was not changed') } = {}) {
    const nodes = ['rpg_tracker_enabled', 'rpg-tracker-enable-btn'].map(id => root?.querySelector?.(`#${id}`));
    const previous = bindings.get(root);
    if (previous && nodes.every((node, i) => node === previous.nodes[i])) return previous;
    previous?.dispose();
    const controller = previous?.controller || createController({ onSaved: () => { bindings.get(root)?.render(); } });
    const listeners = [];
    const setBusy = busy => { for (const node of nodes) if (node) node.disabled = busy; };
    const paint = () => {
        render();
        if (controller.pendingEnabled() !== undefined) {
            for (const node of nodes) if (node) node.title = 'Retry pending power change (or reload)';
        } else if (nodes[0]) nodes[0].title = 'Enable or disable Multihog Framework';
    };
    nodes.forEach((node, index) => {
        if (!node) return;
        const action = async event => {
            event.stopPropagation(); if (node.disabled) return;
            const fence = signal();
            try {
                const enabled = controller.pendingEnabled() ?? (index === 0 ? Boolean(node.checked) : !read('global-config', { fields: ['enabled'] }).value.enabled);
                paint(); setBusy(true);
                await controller.set(enabled);
            } catch (error) { if (!fence.aborted) report(error); }
            finally { const owner = bindings.get(root); owner?.setBusy(controller.isRunning()); owner?.render(); }
        };
        const type = index === 0 ? 'change' : 'click'; node.addEventListener(type, action);
        listeners.push(() => node.removeEventListener(type, action));
    });
    const binding = { nodes, controller, render: paint, setBusy, dispose: () => listeners.forEach(remove => remove()) };
    bindings.set(root, binding); paint(); setBusy(controller.isRunning()); return binding;
}

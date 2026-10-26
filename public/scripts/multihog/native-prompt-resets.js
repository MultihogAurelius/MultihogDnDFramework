import { createPromptResetController } from './prompt-release-controller.js';
import { renderPromptReleaseUi } from './prompt-release-ui.js';
import { holdScheduleControl } from './schedule-status.js';
import { getChatViewSignal } from '../chat-state-client.js';

const controls = [
    ['rpg_tracker_btn_reset_prompt', 'core', 'Reset the State Model prompt and user prompt suffix to the built-in defaults?'],
    ['rpg_tracker_btn_reset_all_prompts', 'stock', 'Reset stock module prompts, activation and order to defaults? Custom modules remain and appear after stock modules. The Core prompt is unchanged.'],
    ['rpg_tracker_router_btn_reset_prompt', 'agent', 'Reset Agent base, shared-context and runtime-fragment prompts to default?'],
    ['rpg_tracker_btn_reset_and_apply_sysprompt', 'all', 'Reset Core, stock module, Lorebook Agent and World prompts? Custom modules, core sections and manual Main remain unchanged.'],
];
const bindings = new WeakMap();
export function bindNativePromptResets(root = globalThis.document, { create = createPromptResetController, signal = getChatViewSignal,
    confirm = message => globalThis.confirm(message), render = () => renderPromptReleaseUi(root),
    notify = () => globalThis.toastr?.success('Selected prompt defaults reset. Release acknowledgement is unchanged.', 'Multihog'),
    report = error => globalThis.toastr?.error(error.message, 'Prompt reset was not completed'),
} = {}) {
    const nodes = controls.map(([id]) => root?.querySelector?.(`#${id}`)), prior = bindings.get(root);
    if (prior && nodes.every((node, index) => node === prior.nodes[index])) return prior;
    prior?.dispose(); const owners = new Map(), dispose = [];
    for (const [index, [, preset, message]] of controls.entries()) {
        const button = nodes[index]; if (!button) continue;
        const click = async () => {
            if (button.disabled) return;
            let controller = owners.get(preset);
            if (!controller?.isCurrent()) { controller = create(); owners.set(preset, controller); }
            if (!controller.pending && !confirm(message)) return;
            const release = holdScheduleControl(button, signal());
            try {
                const result = await controller.reset(preset);
                if (controller.isCurrent() && result?.ok && !result.detached) { render(); notify(result); }
            } catch (error) { if (controller.isCurrent()) report(error); }
            finally { release(); }
        };
        button.addEventListener('click', click); dispose.push(() => button.removeEventListener('click', click));
    }
    const record = { nodes, dispose() { for (const stop of dispose) stop(); bindings.delete(root); } };
    bindings.set(root, record); return record;
}

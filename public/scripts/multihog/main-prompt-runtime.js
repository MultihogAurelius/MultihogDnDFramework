import { buildManagedMainPrompt } from './managed-main.js';
import { loadManagedPromptTemplates } from './prompt-template-service.js';
import { registerManagedMainResolver, notifyManagedMainChanged } from './main-prompt-slot.js';
import { getCommittedPromptValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
async function syncLocationMappingRuntime() {
    const runtime = await import('../extensions/multihog/narrative-hooks.js');
    runtime.syncLocationMappingRuntime();
}

/** Install the derived Main slot once; subsequent refreshes read acknowledged component values. */
export function createManagedMainRuntime({ load = loadManagedPromptTemplates, read = getCommittedPromptValues,
    register = registerManagedMainResolver, notify = notifyManagedMainChanged, syncMapping = syncLocationMappingRuntime,
    compose = buildManagedMainPrompt } = {}) {
    let ready;
    return async function refresh() {
        await syncMapping();
        const installing = !ready;
        if (!ready) {
            ready = load().then(templates => {
                register(() => {
                    const values = read();
                    if (values.customSysprompt) return null;
                    const name = values.diceFunctionTool ? 'sysprompt.txt' : 'sysprompt_legacy.txt';
                    return { content: compose(templates[name], values), readOnly: true };
                });
            }).catch(error => { ready = null; throw error; });
        }
        await ready;
        if (!installing) notify();
    };
}

export const refreshManagedMain = createManagedMainRuntime();

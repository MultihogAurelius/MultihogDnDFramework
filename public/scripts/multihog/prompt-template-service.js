import { multihogFetch } from './api-fetch.js';

/** First-party shipped prompt source. An unavailable template fails closed. */
let templates;
export async function loadManagedPromptTemplates() {
    if (!templates) {
        templates = Promise.all(['sysprompt.txt', 'sysprompt_legacy.txt'].map(async name => {
            const response = await multihogFetch(`/scripts/extensions/multihog/${name}`);
            if (!response.ok) throw new Error(`Could not load managed Main template ${name} (HTTP ${response.status}).`);
            return [name, await response.text()];
        })).then(Object.fromEntries).catch(error => { templates = null; throw error; });
    }
    return templates;
}
export async function loadBasePromptTemplate(settings) {
    const sources = await loadManagedPromptTemplates();
    return sources[settings.diceFunctionTool ? 'sysprompt.txt' : 'sysprompt_legacy.txt'];
}

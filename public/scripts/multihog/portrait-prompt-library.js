import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { FACTORY_PORTRAIT_PROMPT_PRESETS } from './portrait-prompt-contract.js';
import { commitNativePortraitPromptIntent, refreshNativeAgentConfiguration } from './native-agent-configuration.js';
import { registerPromptConfigurationView } from './prompt-configuration-views.js';

const bindings = new WeakMap();
export function refreshPortraitPromptLibrary(root = globalThis.document) { bindings.get(root)?.rebind().refresh(); }

/** The library renders labels and submits captured intents; it never owns settings. */
export function bindPortraitPromptLibrary(root = globalThis.document, {
    identity = getChatIdentity, signal = getChatViewSignal, read = readStateComponent, flush = flushStateSaves,
    commit = commitNativePortraitPromptIntent, refreshControls = () => refreshNativeAgentConfiguration(root),
    askName = () => globalThis.prompt('Enter a name for this portrait prompt setup:', 'My Portrait Prompts'),
    confirm = message => globalThis.confirm(message),
    notify = message => globalThis.toastr?.success(message, 'Portrait Prompt Library'),
    report = error => globalThis.toastr?.error(error.message, 'Portrait prompt action was not saved'),
} = {}) {
    const nodes = ['rpg_portrait_prompt_presets_container', 'rpg_portrait_prompt_presets_list', 'rpg_portrait_prompt_preset_save_btn']
        .map(id => root?.querySelector?.(`#${id}`));
    const prior = bindings.get(root);
    if (prior && nodes.every((node, i) => prior.nodes[i] === node)) return prior;
    prior?.dispose();
    const [container, list, saveButton] = nodes;
    let busy = false;
    const capture = () => { const target = identity(), fence = signal(); return { chatId: target.chatId || '', signal: fence, root }; };
    const current = context => !context.signal.aborted && (identity().chatId || '') === context.chatId
        && root.querySelector('#rpg_portrait_prompt_presets_list') === list;
    const labels = () => read('global-config', { fields: ['savedPortraitPromptPresets', 'activePortraitPromptPresetId'] }).value;
    async function run(intent, context, message) {
        await commit(intent, context);
        if (current(context)) { refreshControls(); refresh(); notify(message); }
    }
    async function action(task) {
        if (busy) return;
        const context = capture(); busy = true;
        if (saveButton) saveButton.disabled = true;
        try { await task(context); }
        catch (error) { if (current(context)) report(error); }
        finally { busy = false; if (saveButton) saveButton.disabled = false; }
    }
    function refresh() {
        if (!container || !list) return;
        container.style.display = 'block'; list.replaceChildren();
        const state = labels();
        const heading = text => {
            const node = root.createElement('div'); node.textContent = text;
            node.style.cssText = 'font-size:0.78em;font-weight:bold;opacity:0.7;margin:6px 0 2px;'; list.appendChild(node);
        };
        const row = ({ name, title, active, intent, removable }) => {
            const line = root.createElement('div'); line.className = 'flex-container alignitemscenter gap-1';
            line.style.cssText = `padding:4px 8px;border-radius:4px;background:${active ? 'rgba(120,180,255,0.12)' : 'rgba(255,255,255,0.05)'}`;
            if (active) line.style.outline = '1px solid rgba(120,180,255,0.35)';
            const label = root.createElement('button'); label.type = 'button'; label.textContent = name;
            label.title = title || 'Load this portrait prompt setup'; label.className = 'menu_button interactable';
            label.style.cssText = 'flex:1;font-size:0.85em;justify-content:flex-start;text-align:left;margin:0;';
            label.addEventListener('click', () => { void action(context => run(intent, context, `Loaded portrait style: ${name}`)); });
            line.appendChild(label);
            if (removable) {
                const remove = root.createElement('button'); remove.type = 'button'; remove.title = 'Delete setup';
                remove.className = 'menu_button fa-solid fa-trash-can interactable';
                remove.style.margin = '0';
                remove.addEventListener('click', () => { void action(async context => {
                    if (confirm(`Delete the portrait prompt setup "${name}"?`)) await run({ type: 'delete', name }, context, `Deleted setup: ${name}`);
                }); });
                line.appendChild(remove);
            }
            list.appendChild(line);
        };
        heading('Factory Art Styles');
        for (const preset of FACTORY_PORTRAIT_PROMPT_PRESETS) row({ ...preset, title: preset.description,
            active: state.activePortraitPromptPresetId === preset.id, intent: { type: 'factory', id: preset.id } });
        const entries = Object.keys(state.savedPortraitPromptPresets || {});
        heading(entries.length ? 'Your Saved Setups' : 'Your Saved Setups (none yet)');
        for (const name of entries) row({ name, active: state.activePortraitPromptPresetId === `user:${name}`,
            intent: { type: 'load', name }, removable: true });
    }
    const save = () => { void action(async context => {
        const name = String(askName() || '').trim(); if (!name) return;
        await flush(); if (!current(context)) return;
        const overwrite = Object.hasOwn(labels().savedPortraitPromptPresets || {}, name);
        if (overwrite && !confirm(`A setup named "${name}" already exists. Overwrite?`)) return;
        await run({ type: 'save', name, overwrite }, context, `Saved "${name}" to library.`);
    }); };
    saveButton?.addEventListener('click', save);
    const stop = registerPromptConfigurationView(root, 'portrait-prompt-library', refresh);
    const record = { nodes, refresh, rebind: () => bindPortraitPromptLibrary(root,
        { identity, signal, read, flush, commit, refreshControls, askName, confirm, notify, report }),
    dispose() { stop(); saveButton?.removeEventListener('click', save); bindings.delete(root); } };
    bindings.set(root, record); refresh(); return record;
}

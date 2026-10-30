import { DEFAULT_MODULES, MODULE_BOOK_CATEGORY } from '../extensions/multihog/src/state/default-modules.js';
import { resolveLoreCategoryInstruction } from './npc-card-preferences.js';
import { createLoreDefinitionEditor, readLoreDefinitionView } from './lore-definition-editor.js';
import { registerPromptConfigurationView } from './prompt-configuration-views.js';

/** Detached drafts stay local until the owning intent has an acknowledged revision. */
export function mountLoreDefinitionControls(panel, { buildSlotBar, read = readLoreDefinitionView,
    editor = createLoreDefinitionEditor(), report = error => toastr.error(error.message, 'Lorebook Agent'),
    confirmReset = message => confirm(message) } = {}) {
    const doc = panel.ownerDocument;
    const stockList = panel.querySelector('#rt-agent-stock-modules-list');
    const customList = panel.querySelector('#rt-agent-custom-tags-list');
    const add = panel.querySelector('#rt-agent-add-custom-tag');
    const retry = doc.createElement('button');
    retry.type = 'button'; retry.textContent = 'Retry pending category change'; retry.hidden = true;
    customList?.after(retry);
    let retryRequest = null, draft = false;
    for (const list of [stockList, customList]) list?.addEventListener('input', () => { draft = true; });
    const inputs = () => [...(stockList?.querySelectorAll('input, textarea, button') || []),
        ...(customList?.querySelectorAll('input, textarea, button') || []), ...(add ? [add] : [])];
    const disable = value => inputs().forEach(input => { input.disabled = value; });
    async function commit(operation, revision) {
        disable(true); retry.disabled = true;
        try {
            const result = await editor.submit(operation, revision);
            draft = false;
            retryRequest = null; retry.hidden = true;
            if (!result.detached) refresh();
            return true;
        } catch (error) {
            retryRequest = editor.hasPending() ? { operation, revision } : null;
            retry.hidden = !retryRequest;
            report(error);
            return false;
        } finally { disable(editor.hasPending()); retry.disabled = false; }
    }
    retry.addEventListener('click', () => { if (retryRequest) void commit(retryRequest.operation, retryRequest.revision); });
    function instruction(row, value, save) {
        const input = doc.createElement('textarea');
        input.value = value; input.rows = 2;
        input.title = 'Instruction text — guidance about what to write in each slot';
        input.style.cssText = 'width:100%; background:rgba(0,0,0,0.3); color:var(--rt-text); border:1px solid rgba(255,255,255,0.1); border-radius:3px; font-size:0.692em; padding:2px 4px; box-sizing:border-box; margin-top:2px; resize:vertical !important; min-height:38px; font-family:inherit;';
        input.addEventListener('change', () => void save('instruction', input.value));
        row.append(input);
    }
    function row() {
        const result = doc.createElement('div');
        result.style.cssText = 'margin-bottom:8px; padding-bottom:6px; border-bottom:1px solid rgba(255,255,255,0.05);';
        return result;
    }
    function heading() {
        const result = doc.createElement('div');
        result.style.cssText = 'display:flex; align-items:center; gap:4px; margin-bottom:3px;';
        return result;
    }
    function refresh() {
        if (panel.isConnected === false || draft || editor.isBusy() || editor.hasPending()) return;
        const view = read();
        stockList?.replaceChildren(); customList?.replaceChildren();
        for (const [id, defaults] of Object.entries(DEFAULT_MODULES)) {
            if (id === 'world' || !stockList) continue;
            const config = { ...defaults, ...view.values.routerModules?.[id] };
            const target = row(), header = heading();
            const enabled = doc.createElement('input'); enabled.type = 'checkbox'; enabled.checked = config.enabled;
            enabled.className = 'rt-agent-module-check'; enabled.style.cssText = 'cursor:pointer; margin:0; flex-shrink:0;';
            const label = doc.createElement('span'); label.textContent = `${MODULE_BOOK_CATEGORY[id] || config.tag} (${config.tag})`;
            label.style.cssText = 'font-size:0.769em; font-weight:bold; opacity:0.7; flex:1;';
            const reset = doc.createElement('button'); reset.type = 'button'; reset.textContent = '↶'; reset.title = 'Reset slots and instruction to default';
            reset.className = 'rt-agent-module-reset'; reset.style.cssText = 'background:transparent; border:none; color:var(--rt-accent); cursor:pointer; font-size:0.692em; padding:0 4px; opacity:0.5;';
            const save = (field, value) => commit({ type: 'stock-set', id, field, value }, view.revision);
            enabled.addEventListener('change', async () => { if (!await save('enabled', enabled.checked)) enabled.checked = config.enabled; });
            reset.addEventListener('click', () => { if (confirmReset(`Reset ${config.tag} module slots and instruction to default?`)) void commit({ type: 'stock-reset', id }, view.revision); });
            header.append(enabled, label, reset); target.append(header);
            target.append(buildSlotBar(config.tag, config.format, value => save('format', value)));
            instruction(target, resolveLoreCategoryInstruction(id, view.values, config.instruction), save);
            stockList.append(target);
        }
        for (const tag of view.values.routerCustomTags || []) {
            if (!customList) break;
            const target = row(), header = heading();
            const name = doc.createElement('input'); name.value = tag.tag; name.maxLength = 32;
            name.style.cssText = 'width:90px; flex-shrink:0; background:rgba(0,0,0,0.3); color:var(--rt-text); border:1px solid rgba(255,255,255,0.1); border-radius:3px; font-size:0.769em; font-weight:bold; padding:1px 4px; box-sizing:border-box;';
            name.title = 'Custom category code';
            const save = (field, value) => commit({ type: 'custom-set', id: tag.tag, field, value }, view.revision);
            name.addEventListener('change', () => void save('tag', name.value.trim().toUpperCase()));
            const preview = doc.createElement('span');
            preview.style.cssText = 'font-size:0.692em; opacity:0.5; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
            preview.textContent = `→ ..._${tag.tag.charAt(0).toUpperCase()}${tag.tag.slice(1).toLowerCase()}`;
            const remove = doc.createElement('button'); remove.type = 'button'; remove.textContent = '✕'; remove.title = 'Delete this custom tag';
            remove.style.cssText = 'background:#422; color:#f99; border:none; font-size:0.692em; cursor:pointer; padding:1px 6px; border-radius:3px;';
            remove.addEventListener('click', () => void commit({ type: 'custom-delete', id: tag.tag }, view.revision));
            header.append(name, preview, remove); target.append(header);
            target.append(buildSlotBar(tag.tag, tag.format, value => save('format', value)));
            instruction(target, tag.instruction || '', save); customList.append(target);
        }
        if (add) add.onclick = () => void commit({ type: 'custom-create' }, view.revision);
    }
    registerPromptConfigurationView(doc, 'lore-definitions', refresh);
    refresh();
    return { refresh };
}

import { DiffMatchPatch, DOMPurify } from '../lib.js';
import { Popup, POPUP_TYPE } from './popup.js';
import { copyText } from './utils.js';
import { createPromptInspectionReader } from './prompt-inspection-client.js';

function textNode(tag, text, parent) {
    const node = document.createElement(tag); node.textContent = text; parent?.append(node); return node;
}
const rawPrompt = view => JSON.stringify(view.messages, null, 2);
function section(root, title, text) {
    const details = document.createElement('details');
    textNode('summary', title, details);
    const pre = textNode('pre', text, details);
    pre.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;text-align:left;';
    root.append(details); return details;
}

/** SQLite owns prompt evidence; this popup holds a transient, read-only view. */
export async function showPromptInspection(messageId, { previousMessageId = null } = {}) {
    const reader = createPromptInspectionReader();
    const view = await reader.read(messageId);
    const content = document.createElement('div'); content.style.textAlign = 'left';
    textNode('h3', 'Narrator prompt inspection', content);
    if (!view.available) {
        textNode('p', view.message || 'No retained prompt is available for this variant.', content);
    } else {
        textNode('p', [view.provider, view.model].filter(Boolean).join(' · '), content);
        textNode('p', 'Run: ' + view.runId + ' · Variant: ' + view.variantId, content);
        if (view.inherited) textNode('p', 'Inherited from the originating run in chat ' + view.sourceChatId + '.', content);
        textNode('p', view.scope, content);
        if (view.accounting) textNode('p', 'Reference text count (' + view.accounting.tokenizer + '): '
            + view.accounting.messageTextTokens + ' tokens. Provider framing, tools and media are excluded.', content);
        const copy = textNode('button', 'Copy initial prompt', content); copy.type = 'button'; copy.className = 'menu_button';
        copy.addEventListener('click', () => { void copyText(rawPrompt(view)).catch(error => toastr.error(error.message, 'Copy failed')); });
        section(content, 'Initial composed messages', rawPrompt(view)).open = true;
        for (const contribution of view.contributions) section(content, 'Contribution: ' + contribution.kind, String(contribution.content || ''));
        section(content, 'Committed tool transcript (' + view.toolTranscript.length + ')', JSON.stringify(view.toolTranscript, null, 2));
        if (view.providerAccounting?.length) section(content, 'Provider requests and reported usage', JSON.stringify(view.providerAccounting, null, 2));
        if (previousMessageId) {
            const compare = textNode('button', 'Compare previous message prompt', content); compare.type = 'button'; compare.className = 'menu_button';
            compare.addEventListener('click', async () => {
                compare.disabled = true;
                try {
                    const previous = await reader.read(previousMessageId);
                    if (!previous.available) throw new Error('The previous message has no retained prompt.');
                    const dmp = new DiffMatchPatch(); dmp.Diff_Timeout = 2;
                    const output = document.createElement('div'); output.style.textAlign = 'left';
                    output.innerHTML = DOMPurify.sanitize(dmp.diff_prettyHtml(dmp.diff_main(rawPrompt(previous), rawPrompt(view))));
                    reader.assertCurrent(); await new Popup(output, POPUP_TYPE.TEXT, null, { allowVerticalScrolling: true, leftAlign: true }).show();
                } catch (error) { toastr.error(error.message, 'Prompt comparison unavailable'); }
                finally { compare.disabled = false; }
            });
        }
    }
    reader.assertCurrent();
    await new Popup(content, POPUP_TYPE.TEXT, null, { allowVerticalScrolling: true, leftAlign: true }).show();
}

const bindings = new WeakMap();
export function bindPromptInspectionControl(element, { messageId, previousMessageId = null }) {
    if (!element) return;
    const previous = bindings.get(element);
    if (previous) element.removeEventListener('click', previous);
    if (!messageId) { bindings.delete(element); return; }
    const action = async () => {
        try { await showPromptInspection(messageId, { previousMessageId }); }
        catch (error) { toastr.error(error.message, 'Prompt inspection unavailable'); }
    };
    element.addEventListener('click', action); bindings.set(element, action);
}

import { callGenericPopup, POPUP_TYPE } from '../popup.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { createRelationshipPreferenceControl } from './relationship-preference-control.js';
import { getChatViewSignal } from '../chat-state-client.js';

const pending = new WeakMap(), busy = new WeakSet();
export async function showRelationshipSettings({ root = globalThis.document, create = createRelationshipPreferenceControl,
    popup = callGenericPopup, onSaved = () => {}, signal = getChatViewSignal } = {}) {
    if (busy.has(root)) return;
    busy.add(root);
    const fence = signal(); let editor;
    try {
        editor = pending.get(root);
        if (!editor?.isCurrent()) { pending.delete(root); editor = null; }
        let changes = editor?.pending;
        if (!changes) {
            editor = await create();
            const body = root.createElement('div'), mode = editor.values.npcRelationshipUpdateMode;
            body.innerHTML = `<div style="min-width:320px;text-align:left;">
                <h3>Relationship Update Method</h3>
                <p>Select one method. The inactive method receives no instructions and does not run.</p>
                <label style="display:block;margin:12px 0;"><input type="radio" name="rpg_relationship_update_mode" value="state_tracker" ${mode === 'state_tracker' ? 'checked' : ''}> State Tracker Tags</label>
                <p>State Tracker emits a temporary <code>[RELATIONS]</code> block and code applies its lines.</p>
                <label style="display:block;margin:12px 0;"><input type="radio" name="rpg_relationship_update_mode" value="regex" ${mode === 'regex' ? 'checked' : ''}> Narrator Regex</label>
                <p>Parses <code>(Friendship: Name +X)</code> annotations from narrator output.</p>
                <label for="rpg_relationship_state_tracker_prompt">State Tracker relationship instruction</label>
                <button id="rpg_relationship_state_tracker_prompt_reset" type="button" class="menu_button interactable">Reset to built-in</button>
                <p>Used only with State Tracker Tags. Optional placeholders: <code>{{max}}</code> and <code>{{full_audit_rule}}</code>.</p>
                <textarea id="rpg_relationship_state_tracker_prompt" rows="13" style="width:100%;resize:vertical;box-sizing:border-box;">${escapeHtml(editor.values.npcRelationshipStateTrackerPrompt || editor.builtInPrompt)}</textarea>
            </div>`;
            const prompt = body.querySelector('#rpg_relationship_state_tracker_prompt');
            body.querySelector('#rpg_relationship_state_tracker_prompt_reset').addEventListener('click', () => { prompt.value = editor.builtInPrompt; prompt.focus(); });
            if (!await popup(body, POPUP_TYPE.CONFIRM, '', { okButton: 'Apply', cancelButton: 'Cancel' })) return { cancelled: true };
            if (!editor.isCurrent()) return { detached: true };
            const text = prompt.value.trim();
            changes = { npcRelationshipUpdateMode: body.querySelector('input[name="rpg_relationship_update_mode"]:checked')?.value,
                npcRelationshipStateTrackerPrompt: text === editor.builtInPrompt ? '' : text };
            pending.set(root, editor);
        }
        let result;
        try { result = await editor.save(changes); }
        finally { if (!editor.pending) pending.delete(root); }
        if (!result.detached) await onSaved();
        return result;
    } catch (error) {
        if (fence.aborted || (editor && !editor.isCurrent())) return { detached: true };
        throw error;
    } finally { busy.delete(root); }
}

import { callGenericPopup, POPUP_TYPE } from '../popup.js';
import { createNpcCardPreferenceEditor } from './npc-card-preference-editor.js';

const pending = new WeakMap(), busy = new WeakSet();
const controls = [
    ['npcPortraits', 'Show NPC Portraits', 'checkbox'], ['npcMajorWords', 'Major NPC Total Word Target', 'number', 1, 5000],
    ['npcMinorWords', 'Minor NPC Total Word Target', 'number', 1, 5000], ['npcRelationshipBars', 'Relationship System', 'checkbox'],
    ['npcRelationshipToast', 'Show Relationship Float Feedback', 'checkbox'], ['npcAddAsIsMode', 'Add as is Import Mode', 'select'],
    ['npcRelationshipMax', 'Relationship Max — this chat (± range)', 'number', 10, 10000],
    ['ignoreNpcImportLimits', 'Ignore Word Limits When Importing Character Cards', 'checkbox'],
];
/** All modal fields are local draft controls; one inspected transaction owns Save. */
export async function showNpcCardSettings({ root = globalThis.document, create = createNpcCardPreferenceEditor,
    popup = callGenericPopup, editNpcSections = () => {}, editPcSections = () => {}, onSaved = () => {},
    notify = () => globalThis.toastr?.success('NPC and PC card settings saved.', 'NPC and PC Card Settings'),
} = {}) {
    if (busy.has(root)) return;
    busy.add(root);
    try {
        let editor = pending.get(root);
        if (!editor?.isCurrent()) { pending.delete(root); editor = null; }
        if (!editor?.pending) {
            editor = await create();
            const body = root.createElement('div'), title = root.createElement('h3'); title.textContent = 'NPC and PC Card Settings'; body.append(title);
            const nodes = new Map();
            for (const [key, label, kind, min, max] of controls) {
                const line = root.createElement('label'), caption = root.createElement('span'), input = root.createElement(kind === 'select' ? 'select' : 'input');
                caption.textContent = label; line.style.cssText = 'display:flex;gap:12px;justify-content:space-between;align-items:center;margin:12px 0;';
                if (kind === 'select') for (const [value, name] of [['literal', 'Literal — no AI'], ['ai_review', 'AI Review']]) {
                    const option = root.createElement('option'); option.value = value; option.textContent = name; input.append(option);
                }
                else { input.type = kind; if (kind === 'number') { input.min = String(min); input.max = String(max); input.step = '1'; } }
                if (kind === 'checkbox') input.checked = editor.preferences[key]; else input.value = String(editor.preferences[key]);
                line.append(caption, input); body.append(line); nodes.set(key, input);
            }
            const note = root.createElement('p'); note.textContent = `New-chat relationship default: ${editor.preferences.npcRelationshipMaxDefault}. Factory NPC instructions follow these settings; custom category instructions remain unchanged.`; body.append(note);
            for (const [label, open] of [['Edit NPC Sections', editNpcSections], ['Edit PC Sections', editPcSections]]) {
                const button = root.createElement('button'); button.type = 'button'; button.textContent = label;
                button.addEventListener('click', () => { void Promise.resolve(open()).catch(error => globalThis.toastr?.error(error.message)); }); body.append(button);
            }
            if (!await popup(body, POPUP_TYPE.CONFIRM, '', { okButton: 'Save', cancelButton: 'Cancel', wide: false })) return { cancelled: true };
            if (!editor.isCurrent()) return { detached: true };
            const values = Object.fromEntries(controls.map(([key, , kind]) => [key,
                kind === 'checkbox' ? nodes.get(key).checked : kind === 'number' ? Number(nodes.get(key).value) : nodes.get(key).value]));
            pending.set(root, editor);
            const result = await editor.save(values);
            pending.delete(root);
            if (!result.detached) { await onSaved(); notify(); } return result;
        }
        const result = await editor.save(editor.pending); pending.delete(root);
        if (!result.detached) { await onSaved(); notify(); } return result;
    } finally { busy.delete(root); }
}

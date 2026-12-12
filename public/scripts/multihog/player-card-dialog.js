import { Popup, POPUP_TYPE } from '../popup.js';
import { createPlayerCardEditor } from './player-card-editor.js';
import { readCampaignRecordsView } from './campaign-records-view.js';
import { resolvePortraitSrcForPlayerCharacter } from '../extensions/multihog/portraits.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { renderSectionsHtml } from './card-sections-view.js';
import { saveCampaignNpcToLibrary } from './campaign-card-library.js';
import { refreshAgentManifestNow } from './agent-view-refresh.js';

export async function showPlayerCardDetail(startInEditMode = false, { editor } = {}) {
    let pcEditor, pc;
    try {
        pcEditor = editor || createPlayerCardEditor();
        pcEditor.assertCurrent();
        pc = pcEditor.card;
        if (!pc) throw new Error('No Player Card is linked to this campaign.');
    } catch (error) { toastr.error(error.message, 'Player Card unavailable'); return; }
    const s = readCampaignRecordsView();
    let saving = false;
    const refreshAfterSave = () => {
        void refreshAgentManifestNow().catch(error => toastr.warning(error.message || 'Reload Campaign Records.', 'Player Card saved; view refresh failed'));
    };
    const persistPc = async bio => {
        if (saving) throw new Error('Wait for the pending Player Card save.');
        saving = true;
        const controls = [...popupDom.querySelectorAll('button, textarea')].map(node => [node, node.disabled]);
        controls.forEach(([node]) => { node.disabled = true; });
        try { pc = await pcEditor.saveBio(bio); pcEditor.assertCurrent(); }
        finally { saving = false; controls.forEach(([node, disabled]) => { node.disabled = disabled; }); }
    };

    const popupPortraitSrc = resolvePortraitSrcForPlayerCharacter(s, pc.name);
    const hidePortrait = s.npcPortraits === false;
    const popupPortraitEl = popupPortraitSrc
        ? `<img src="${escapeHtml(popupPortraitSrc)}" style="width:100%;height:auto;aspect-ratio:1;object-fit:cover;border-radius:12px;border:2px solid rgba(120,80,220,0.5);box-shadow:0 4px 20px rgba(0,0,0,0.4);" alt="${escapeHtml(pc.name)}">`
        : `<div style="width:100%;aspect-ratio:1;border-radius:12px;background:var(--SmartThemeBorderColor, rgba(128,128,128,0.1));border:2px solid rgba(120,80,220,0.3);display:flex;align-items:center;justify-content:center;font-size:64px;opacity:0.25;color:var(--SmartThemeBodyColor, inherit);">👤</div>`;

    const popupDom = document.createElement('div');
    popupDom.style.cssText = 'width:100%;box-sizing:border-box;padding:24px;text-align:left;font-family:var(--rt-font, system-ui, sans-serif);color:var(--SmartThemeBodyColor, inherit);max-height:85vh;overflow-y:auto;';

    const sectionsInitialHtml = renderSectionsHtml(pc.bio, true) || '<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found.</div>';

    popupDom.innerHTML = `
        <div style="display:flex;gap:24px;margin-bottom:20px;align-items:flex-start;flex-wrap:wrap;">
            ${hidePortrait ? '' : `<div style="flex-shrink:0;width:280px;">${popupPortraitEl}</div>`}
            <div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:8px;">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
                    <div style="font-size:24px;font-weight:bold;color:#c4b5fd;line-height:1.2;">${escapeHtml(pc.name)}</div>
                    <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end;">
                        <button class="rt-npc-popup-edit-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;">✏️ Edit Text</button>
                        <button class="rt-npc-popup-ai-edit-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;background:rgba(120,80,220,0.15);border-color:rgba(120,80,220,0.5);color:#c4b5fd;">✨ Edit with AI</button>
                        <button class="rt-npc-popup-library-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;">📚 Save to Library</button>
                    </div>
                </div>
                <span style="font-size:11px;padding:3px 10px;border-radius:10px;font-weight:bold;align-self:flex-start;background:rgba(120,80,220,0.15);color:#c4b5fd;border:1px solid rgba(120,80,220,0.5);">Player Character</span>
            </div>
        </div>
        <div style="border-top:2px solid rgba(120,80,220,0.2);padding-top:18px;">
            <div class="rt-npc-popup-view">
                <div class="rt-npc-popup-sections">${sectionsInitialHtml}</div>
            </div>
            <div class="rt-npc-popup-edit" style="display:none;flex-direction:column;gap:10px;">
                <div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">✏️ Editing Player Character Content</div>
                <textarea class="rt-npc-popup-textarea" spellcheck="false" style="width:100%;min-height:420px;box-sizing:border-box;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.3));color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(120,80,220,0.5);border-radius:8px;padding:12px;font-family:monospace;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
                <div style="display:flex;gap:8px;justify-content:flex-end;">
                    <button class="rt-npc-popup-cancel-btn menu_button" style="font-size:12px;padding:5px 14px;">Cancel</button>
                    <button class="rt-npc-popup-save-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(120,80,220,0.2);border-color:rgba(120,80,220,0.5);color:#c4b5fd;font-weight:bold;">💾 Save</button>
                </div>
            </div>
            <div class="rt-npc-popup-ai-edit" style="display:none;flex-direction:column;gap:10px;">
                <div style="font-size:11px;font-weight:bold;color:rgba(120,80,220,0.9);text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">✨ AI Edit Request</div>
                <textarea class="rt-npc-popup-ai-instructions" spellcheck="true" placeholder="Describe what you want changed or iterated on… e.g. 'Make the background more tied to the ongoing war' or 'Give her a more cynical personality'" style="width:100%;min-height:90px;box-sizing:border-box;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.3));color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(120,80,220,0.5);border-radius:8px;padding:12px;font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
                <div style="display:flex;gap:8px;justify-content:flex-end;">
                    <button class="rt-npc-popup-ai-cancel-btn menu_button" style="font-size:12px;padding:5px 14px;">Cancel</button>
                    <button class="rt-npc-popup-ai-generate-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(120,80,220,0.2);border-color:rgba(120,80,220,0.5);color:#c4b5fd;font-weight:bold;">✨ Generate</button>
                </div>
                <div class="rt-npc-popup-ai-preview" style="display:none;flex-direction:column;gap:8px;">
                    <div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;">Preview — Review before applying</div>
                    <textarea class="rt-npc-popup-ai-preview-text" spellcheck="false" style="width:100%;min-height:320px;box-sizing:border-box;background:rgba(0,0,0,0.35);color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(120,80,220,0.3);border-radius:8px;padding:12px;font-family:monospace;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        <button class="rt-npc-popup-ai-regen-btn menu_button" style="font-size:12px;padding:5px 14px;">🔄 Regenerate</button>
                        <button class="rt-npc-popup-ai-apply-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(0,200,140,0.15);border-color:rgba(0,200,140,0.5);color:#00c88c;font-weight:bold;">✅ Apply</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    const viewPane = popupDom.querySelector('.rt-npc-popup-view');
    const editPane = popupDom.querySelector('.rt-npc-popup-edit');
    const aiEditPane = popupDom.querySelector('.rt-npc-popup-ai-edit');
    const textarea = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-textarea'));
    const editBtn = popupDom.querySelector('.rt-npc-popup-edit-btn');
    const aiEditBtn = popupDom.querySelector('.rt-npc-popup-ai-edit-btn');
    const libraryBtn = popupDom.querySelector('.rt-npc-popup-library-btn');
    const cancelBtn = popupDom.querySelector('.rt-npc-popup-cancel-btn');
    const saveBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-save-btn'));
    const sectionsDiv = popupDom.querySelector('.rt-npc-popup-sections');
    const aiInstructionsEl = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-ai-instructions'));
    const aiCancelBtn = popupDom.querySelector('.rt-npc-popup-ai-cancel-btn');
    const aiGenerateBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-generate-btn'));
    const aiPreviewPane = popupDom.querySelector('.rt-npc-popup-ai-preview');
    const aiPreviewText = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-ai-preview-text'));
    const aiRegenBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-regen-btn'));
    const aiApplyBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-apply-btn'));

    let paneEpoch = 0;
    const showPane = (pane) => {
        paneEpoch++;
        viewPane.style.display = 'none';
        editPane.style.display = 'none';
        aiEditPane.style.display = 'none';
        if (pane) pane.style.display = 'flex';
    };

    const startEdit = () => {
        textarea.value = pc.bio || '';
        showPane(editPane);
        textarea.focus();
    };

    editBtn.addEventListener('click', startEdit);

    libraryBtn?.addEventListener('click', async () => {
        await saveCampaignNpcToLibrary({
            name: pc.name,
            label: pc.name,
            content: pc.bio || '',
            keys: [pc.name],
        }, { isPlayer: true });
    });

    cancelBtn.addEventListener('click', () => showPane(viewPane));

    saveBtn.addEventListener('click', async () => {
        try {
            await persistPc(textarea.value);
            const newHtml = renderSectionsHtml(pc.bio, true) || `<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found.</div>`;
            sectionsDiv.innerHTML = newHtml;
            showPane(viewPane);
            refreshAfterSave();
            // @ts-ignore
            if (typeof toastr !== 'undefined') toastr.success('Player Character saved.', 'Campaign Records');
        } catch (error) { toastr.error(error.message, 'Player Card not saved'); }
    });

    // ── AI Edit ────────────────────────────────────────────
    aiEditBtn.addEventListener('click', () => {
        aiPreviewPane.style.display = 'none';
        aiInstructionsEl.value = '';
        showPane(aiEditPane);
        aiInstructionsEl.focus();
    });

    aiCancelBtn.addEventListener('click', () => showPane(viewPane));

    const runAiEdit = async () => {
        const instructions = aiInstructionsEl.value.trim();
        if (!instructions) { toastr['warning']('Please describe what you want changed.', 'Edit with AI'); return; }
        aiGenerateBtn.disabled = true; aiRegenBtn.disabled = true;
        aiGenerateBtn.textContent = '⏳ Generating…';
        const epoch = paneEpoch;
        const previousPreview = aiPreviewText.value;
        try {
                const trimmed = await pcEditor.generate(instructions);
                if (!popupDom.isConnected || paneEpoch !== epoch || aiInstructionsEl.value.trim() !== instructions || aiPreviewText.value !== previousPreview) return;
                if (trimmed) {
                    aiPreviewText.value = trimmed;
                    aiPreviewPane.style.display = 'flex';
                } else {
                    toastr['warning']('AI returned an empty result. Please try again.', 'Edit with AI');
                }
            } catch (err) {
                toastr['error'](`AI edit failed: ${String(err.message || err).substring(0, 120)}`, 'Edit with AI');
            } finally {
            aiGenerateBtn.disabled = false; aiRegenBtn.disabled = false;
            aiGenerateBtn.textContent = '✨ Generate';
            }
        };

        aiGenerateBtn.addEventListener('click', runAiEdit);
        aiRegenBtn.addEventListener('click', runAiEdit);

        aiApplyBtn.addEventListener('click', async () => {
            try {
            await persistPc(aiPreviewText.value);
            const newHtml = renderSectionsHtml(pc.bio, true) || `<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found.</div>`;
            sectionsDiv.innerHTML = newHtml;
            showPane(viewPane);
            refreshAfterSave();
            // @ts-ignore
            if (typeof toastr !== 'undefined') toastr.success('Player Character updated via AI.', 'Campaign Records');
        } catch (error) { toastr.error(error.message, 'Player Card not saved'); }
    });

    if (startInEditMode) startEdit();

    const popup = new Popup(popupDom, POPUP_TYPE.TEXT, '', { okButton: 'Close', cancelButton: false, wide: true, large: true });
    popup.onClosing = async () => {
        if (saving) return false;
        if (editPane.style.display === 'none' || textarea.value === (pc.bio || '')) return true;
        try {
            await persistPc(textarea.value);
            refreshAfterSave();
            toastr.success('Player Character saved.', 'Campaign Records');
            return true;
        } catch (error) {
            toastr.error(error.message, 'Player Card not saved');
            return false;
        }
    };
    await popup.show();

}

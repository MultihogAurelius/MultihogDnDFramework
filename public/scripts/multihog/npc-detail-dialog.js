import { Popup, POPUP_TYPE } from '../popup.js';
import { getChatIdentity } from '../chat-state-client.js';
import { readCampaignRecordsView, readNpcRelationship } from './campaign-records-view.js';
import { createNpcEntryEditor } from './npc-entry-editor.js';
import { createNpcRelationshipEditor } from './npc-relationship-editor.js';
import { bindNpcRelationshipControls } from './npc-relationship-controls.js';
import { readVisualState } from './visual-state.js';
import { manifestDrafts } from './manifest-edit-drafts.js';
import { readManifestPinTarget } from './lore-catalog.js';
import { isManifestEntryCurrent } from './manifest-entry-controller.js';
import { isLorebookTaskRunning as isRouterRunning } from '../chat-submission-service.js';
import { getNpcRelationshipMax, clampRelationshipValue, relationshipBarPct } from '../extensions/multihog/src/state/relationship-math.js';
import { renderRelTierDetailed } from './relationship-tier-view.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { lookupCustomPortraitSrc } from '../extensions/multihog/portrait-storage.js';
import { showPortraitSettingsMenu } from './visual-settings-dialogs.js';
import { refreshRenderedView } from './tracker-view.js';
import { refreshAgentManifestNow } from './agent-view-refresh.js';
import { renderSectionsHtml } from './card-sections-view.js';
import { saveCampaignNpcToLibrary } from './campaign-card-library.js';

export async function showNpcDetail(item, rel = readNpcRelationship(item?.id)) {

    if (readManifestPinTarget(item) && !isManifestEntryCurrent(item)) {
        toastr.error('The campaign changed. Reopen this NPC.', 'NPC entry unavailable'); return;
    }
    const chatId = getChatIdentity().chatId;
    const s = readCampaignRecordsView();
    let npcEditor, relationshipEditor;
    try {
        npcEditor = await createNpcEntryEditor(item.id);
        if (s.npcRelationshipBars) { relationshipEditor = await createNpcRelationshipEditor(item.id); rel = relationshipEditor.relationship; }
        npcEditor.assertCurrent();
    }
    catch (error) { toastr.error(error.message, 'NPC entry unavailable'); return; }
    item = { ...item, ...npcEditor.entry };
    const renderEntrySections = () => renderSectionsHtml(item.content, false, { fields: item.fields });

    // Friendship/Affection bars for popup (large version, with editable sliders)
    const makeBigBar = (val, label, colorPos, colorNeg, icon, type) => {
        const relMax = relationshipEditor?.max ?? getNpcRelationshipMax(s);
        const clamped = clampRelationshipValue(val, relMax);
        const pct = relationshipBarPct(clamped, relMax);
        const isPos = clamped >= 0;
        const bgColor = isPos ? colorPos : colorNeg;
        const valColor = clamped === 0 ? 'var(--SmartThemeEmColor, inherit)' : bgColor;
        return `<div style="margin-bottom:14px;">
    <div style="display:grid;grid-template-columns:auto 80px 1fr 40px;align-items:center;column-gap:12px;row-gap:6px;">
        <span style="font-size:20px;">${icon}</span>
        <span style="font-size:13px;color:var(--SmartThemeBodyColor, inherit);opacity:0.65;font-weight:500;">${label}</span>
        <div style="height:12px;background:var(--SmartThemeBorderColor, rgba(128,128,128,0.15));border-radius:6px;position:relative;overflow:hidden;">
            <div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--SmartThemeBorderColor, rgba(128,128,128,0.25));"></div>
            <div id="rt-npc-detail-${type}-fill" style="position:absolute;top:0;bottom:0;border-radius:6px;background:${bgColor};${isPos ? `left:50%;width:${pct}%;` : `right:50%;width:${pct}%;`}transition:width 0.3s ease;"></div>
        </div>
        <input type="number" id="rt-npc-detail-${type}-input" min="-${relMax}" max="${relMax}" step="1" value="${clamped}"
            aria-label="${label} value" style="width:52px;box-sizing:border-box;font-size:14px;font-weight:bold;text-align:right;color:${valColor};font-family:monospace;background:rgba(0,0,0,.18);border:1px solid var(--SmartThemeBorderColor, rgba(128,128,128,.35));border-radius:4px;padding:2px 4px;">
        <div></div>
        <div></div>
        <input type="range" id="rt-npc-detail-${type}-slider" min="-${relMax}" max="${relMax}" value="${clamped}" step="1"
            style="width:100%;margin:0;accent-color:${bgColor};height:4px;cursor:pointer;outline:none;">
        <div></div>
    </div>
    <div id="rt-npc-detail-${type}-tier">${renderRelTierDetailed(type, clamped, relMax)}</div>
                                    </div>`;
    };

    const barsHtml = `
                                    ${makeBigBar(rel.friendship, 'Friendship', '#4ade80', '#ef4444', '🤝', 'friendship')}
                                    ${makeBigBar(rel.affection, 'Affection', '#f472b6', '#a855f7', '💗', 'affection')}
                                `;

    const portraitSrc = lookupCustomPortraitSrc(readVisualState(), item.label, undefined, item.id);
    const hidePortrait = s.npcPortraits === false;

    // Full-size portrait at native stored resolution, with the same
    // click-to-generate/manage overlay used on the small NPC card thumbnails.
    const renderNpcPopupPortraitInner = (src) => {
        const imgOrPlaceholder = src
            ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.label)}">`
            : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:64px;opacity:0.25;color:var(--SmartThemeBodyColor, inherit);">👤</div>`;
        return `${imgOrPlaceholder}<div class="rt-npc-portrait-gen-overlay" title="${src ? 'Manage portrait' : 'Generate portrait'}" style="font-size:32px;">${src ? '⚙️' : '🎨'}</div>`;
    };
    const portraitEl = `<div class="rt-npc-portrait-wrap rt-npc-popup-portrait-wrap" style="width:100%;height:auto;aspect-ratio:1;border-radius:12px;border:2px solid rgba(212,169,64,0.3);box-shadow:0 4px 20px rgba(0,0,0,0.4);">${renderNpcPopupPortraitInner(portraitSrc)}</div>`;

    // Build popup DOM
    const popupDom = document.createElement('div');
    popupDom.style.cssText = 'width:100%;box-sizing:border-box;padding:24px;text-align:left;font-family:var(--rt-font, system-ui, sans-serif);color:var(--SmartThemeBodyColor, inherit);max-height:85vh;overflow-y:auto;';

    // Pre-build section HTML (avoids nested template literals confusing IDE)
    const sectionsInitialHtml = renderEntrySections()
        || '<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found. Click Edit Text to add content.</div>';

    const barsBlockHtml = s.npcRelationshipBars
        ? '<div style="margin-top:20px;">' + barsHtml + '</div>'
        : '';

    const activeStyle = item.is_active
        ? 'background:rgba(0,255,170,0.12);color:#00ffaa;border:1px solid rgba(0,255,170,0.25);'
        : 'background:var(--SmartThemeBorderColor, rgba(128,128,128,0.1));color:var(--SmartThemeBodyColor, inherit);opacity:0.65;border:1px solid var(--SmartThemeBorderColor, rgba(128,128,128,0.2));';
    const activeLabel = item.is_active ? '● Active' : '○ Inactive';

    // Build relationship history log rows (plain string concatenation)
    let relLogHtml = '';
    if (s.npcRelationshipBars) {
        const logEntries = (relationshipEditor?.log || []).slice(0, 20);
        let rows = '';
        for (const e of logEntries) {
            const date = new Date(e.timestamp);
            const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                + ', ' + date.toLocaleDateString([], { month: 'short', day: 'numeric' });
            const sign = e.delta > 0 ? '+' : '';
            const deltaColor = e.delta > 0 ? '#4ade80' : '#ef4444';
            const srcIcon = e.source === 'manual' ? '✋' : '🤖';
            const fieldLabel = e.field === 'friendship' ? '🤝' : '💗';
            rows += '<tr>'
                + '<td style="font-size:10px;color:var(--SmartThemeBodyColor,inherit);opacity:0.5;padding:3px 8px 3px 0;white-space:nowrap;">' + timeStr + '</td>'
                + '<td style="font-size:12px;padding:3px 8px;">' + fieldLabel + '</td>'
                + '<td style="font-size:13px;font-weight:bold;color:' + deltaColor + ';font-family:monospace;padding:3px 8px;">' + sign + e.delta + '</td>'
                + '<td style="font-size:11px;color:var(--SmartThemeBodyColor,inherit);opacity:0.45;padding:3px 0;">' + srcIcon + ' \u2192 ' + (e.newValue >= 0 ? '+' : '') + e.newValue + '</td>'
                + '</tr>';
        }
        relLogHtml = '<div class="rt-npc-log-container" style="border-top:2px solid rgba(212,169,64,0.15);padding-top:18px;margin-top:18px;' + (logEntries.length === 0 ? 'display:none;' : '') + '">'
            + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:4px;">'
            + '<span style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;">📊 Relationship History</span>'
            + '<button class="rt-npc-log-clear-btn" style="background:transparent;border:none;color:#ff5555;cursor:pointer;font-size:10px;opacity:0.6;padding:0;" title="Clear relationship history">🗑️ Clear Log</button>'
            + '</div>'
            + '<table class="rt-npc-log-table" style="width:100%;border-collapse:collapse;">' + rows + '</table>'
            + '</div>';
    }

    popupDom.innerHTML = `
                                    <div style="display:flex;gap:24px;margin-bottom:20px;align-items:flex-start;flex-wrap:wrap;">
    ${hidePortrait ? '' : `<div style="flex-shrink:0;width:280px;">${portraitEl}</div>`}
    <div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
            <div style="font-size:24px;font-weight:bold;color:#d4a940;line-height:1.2;">${escapeHtml(item.label)}</div>
            <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end;">
                <button class="rt-npc-popup-edit-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;">✏️ Edit Text</button>
                <button class="rt-npc-popup-ai-edit-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;background:rgba(212,169,64,0.1);border-color:rgba(212,169,64,0.5);color:#d4a940;">✨ Edit with AI</button>
                <button class="rt-npc-popup-library-btn menu_button" style="flex-shrink:0;font-size:12px;padding:4px 12px;white-space:nowrap;">📚 Save to Library</button>
            </div>
        </div>
        <span style="font-size:11px;padding:3px 10px;border-radius:10px;font-weight:bold;align-self:flex-start;${activeStyle}">${activeLabel}</span>
        ${barsBlockHtml}
    </div>
                                    </div>
                                    <div style="border-top:2px solid rgba(212,169,64,0.15);padding-top:18px;">
    <!-- VIEW PANE -->
    <div class="rt-npc-popup-view">
        <div class="rt-npc-popup-sections">${sectionsInitialHtml}</div>
    </div>
    <!-- EDIT PANE -->
    <div class="rt-npc-popup-edit" style="display:none;flex-direction:column;gap:10px;">
        <div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">✏️ Editing Raw Entry Content</div>
        <textarea class="rt-npc-popup-textarea" spellcheck="false" style="width:100%;min-height:420px;box-sizing:border-box;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.3));color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(212,169,64,0.35);border-radius:8px;padding:12px;font-family:monospace;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button class="rt-npc-popup-cancel-btn menu_button" style="font-size:12px;padding:5px 14px;">Cancel</button>
            <button class="rt-npc-popup-save-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(212,169,64,0.2);border-color:rgba(212,169,64,0.5);color:#d4a940;font-weight:bold;">💾 Save</button>
        </div>
    </div>
    <!-- AI EDIT PANE -->
    <div class="rt-npc-popup-ai-edit" style="display:none;flex-direction:column;gap:10px;">
        <div style="font-size:11px;font-weight:bold;color:rgba(212,169,64,0.9);text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">✨ AI Edit Request</div>
        <textarea class="rt-npc-popup-ai-instructions" spellcheck="true" placeholder="Describe what you want changed or iterated on… e.g. 'Make her backstory more tragic' or 'Add a rivalry with the player character'" style="width:100%;min-height:90px;box-sizing:border-box;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.3));color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(212,169,64,0.5);border-radius:8px;padding:12px;font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button class="rt-npc-popup-ai-cancel-btn menu_button" style="font-size:12px;padding:5px 14px;">Cancel</button>
            <button class="rt-npc-popup-ai-generate-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(212,169,64,0.15);border-color:rgba(212,169,64,0.5);color:#d4a940;font-weight:bold;">✨ Generate</button>
        </div>
        <div class="rt-npc-popup-ai-preview" style="display:none;flex-direction:column;gap:8px;">
            <div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;">Preview — Review before applying</div>
            <textarea class="rt-npc-popup-ai-preview-text" spellcheck="false" style="width:100%;min-height:320px;box-sizing:border-box;background:rgba(0,0,0,0.35);color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(212,169,64,0.3);border-radius:8px;padding:12px;font-family:monospace;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button class="rt-npc-popup-ai-regen-btn menu_button" style="font-size:12px;padding:5px 14px;">🔄 Regenerate</button>
                <button class="rt-npc-popup-ai-apply-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(0,200,140,0.15);border-color:rgba(0,200,140,0.5);color:#00c88c;font-weight:bold;">✅ Apply</button>
            </div>
        </div>
    </div>
                                    </div>
                                    ${relLogHtml}
                                `;



    // Wire up in-popup edit/save/cancel
    const viewPane = popupDom.querySelector('.rt-npc-popup-view');
    const editPane = popupDom.querySelector('.rt-npc-popup-edit');
    const aiEditPane = popupDom.querySelector('.rt-npc-popup-ai-edit');
    const sectionsDiv = popupDom.querySelector('.rt-npc-popup-sections');
    const textarea = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-textarea'));
    const editBtn = popupDom.querySelector('.rt-npc-popup-edit-btn');
    const aiEditBtn = popupDom.querySelector('.rt-npc-popup-ai-edit-btn');
    const libraryBtn = popupDom.querySelector('.rt-npc-popup-library-btn');
    const cancelBtn = popupDom.querySelector('.rt-npc-popup-cancel-btn');
    const saveBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-save-btn'));
    const aiInstructionsEl = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-ai-instructions'));
    const aiCancelBtn = popupDom.querySelector('.rt-npc-popup-ai-cancel-btn');
    const aiGenerateBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-generate-btn'));
    const aiPreviewPane = popupDom.querySelector('.rt-npc-popup-ai-preview');
    const aiPreviewText = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-npc-popup-ai-preview-text'));
    const aiRegenBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-regen-btn'));
    const aiApplyBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-npc-popup-ai-apply-btn'));

    // Portrait click/generate overlay — same behavior as the small NPC card thumbnail.
    const popupPortraitWrap = popupDom.querySelector('.rt-npc-popup-portrait-wrap');
    if (popupPortraitWrap) {
        popupPortraitWrap.addEventListener('click', async (e) => {
            e.stopPropagation();
            const refreshPopupPortrait = () => {
                const newSrc = lookupCustomPortraitSrc(readVisualState(), item.label, undefined, item.id);
                popupPortraitWrap.innerHTML = renderNpcPopupPortraitInner(newSrc);
                void refreshAgentManifestNow().catch(error => toastr.error(error.message, 'NPC view refresh failed'));
                refreshRenderedView();
            };
            await showPortraitSettingsMenu(item.label, refreshPopupPortrait, item.content || '', { entryId: item.id });
        });
    }

    let contentSaving = false;
    const saveNpcContent = async (content, options) => {
        if (contentSaving) return false;
        contentSaving = true;
        const controls = [...popupDom.querySelectorAll('button, textarea')].map(node => [node, node.disabled]);
        controls.forEach(([node]) => { node.disabled = true; });
        try {
            const saved = await npcEditor.saveContent(content, options);
            npcEditor.assertCurrent();
            item = { ...item, ...saved };
            manifestDrafts.discard(chatId, item.id);
            return true;
        } catch (error) {
            toastr.error(error.message, 'NPC entry not saved');
            return false;
        } finally {
            contentSaving = false;
            controls.forEach(([node, disabled]) => { node.disabled = disabled; });
        }
    };
    const refreshAcknowledgedViews = async () => {
        try { await refreshAgentManifestNow(); }
        catch (error) { toastr.warning(error.message || 'Reload Campaign Records.', 'NPC saved; view refresh failed'); }
        try { npcEditor.assertCurrent(); return true; }
        catch { return false; }
    };
    let npcPaneEpoch = 0;
    const npcShowPane = (pane) => {
        npcPaneEpoch++;
        viewPane.style.display = 'none';
        editPane.style.display = 'none';
        aiEditPane.style.display = 'none';
        if (pane) pane.style.display = 'flex';
    };

    editBtn.addEventListener('click', () => {
        textarea.value = item.content || '';
        npcShowPane(editPane);
        textarea.focus();
    });

    libraryBtn?.addEventListener('click', async () => {
        await saveCampaignNpcToLibrary(item);
    });

    cancelBtn.addEventListener('click', () => npcShowPane(viewPane));

    // ── AI Edit ─────────────────────────────────────────
    aiEditBtn.addEventListener('click', () => {
        aiPreviewPane.style.display = 'none';
        aiInstructionsEl.value = '';
        npcShowPane(aiEditPane);
        aiInstructionsEl.focus();
    });

    aiCancelBtn.addEventListener('click', () => npcShowPane(viewPane));

    const runNpcAiEdit = async () => {
        const instructions = aiInstructionsEl.value.trim();
        if (!instructions) { toastr['warning']('Please describe what you want changed.', 'Edit with AI'); return; }
        aiGenerateBtn.disabled = true; aiRegenBtn.disabled = true;
        aiGenerateBtn.textContent = '⏳ Generating…';
        const epoch = npcPaneEpoch;
        const previousPreview = aiPreviewText.value;
        try {
            const trimmed = await npcEditor.generate(instructions);
            if (!popupDom.isConnected || npcPaneEpoch !== epoch || aiInstructionsEl.value.trim() !== instructions || aiPreviewText.value !== previousPreview) return;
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

    aiGenerateBtn.addEventListener('click', runNpcAiEdit);
    aiRegenBtn.addEventListener('click', runNpcAiEdit);

    aiApplyBtn.addEventListener('click', async () => {
        if (contentSaving) return;
        if (isRouterRunning()) {
            // @ts-ignore
            toastr.warning('Agent is running — wait for it to finish before saving.', 'Lorebook Agent');
            return;
        }
        aiApplyBtn.disabled = true;
        aiApplyBtn.textContent = '…';
        const ok = await saveNpcContent(aiPreviewText.value, { fullEntry: true });
        if (ok && await refreshAcknowledgedViews()) {
            const newHtml = renderEntrySections();
            sectionsDiv.innerHTML = newHtml || `<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found.</div>`;
            npcShowPane(viewPane);
            // @ts-ignore
            toastr.success('NPC entry updated via AI.', 'Lorebook Agent');
        }
        aiApplyBtn.disabled = false;
        aiApplyBtn.textContent = '✅ Apply';
    });

    if (relationshipEditor) bindNpcRelationshipControls(popupDom, relationshipEditor, {
        renderTier: renderRelTierDetailed,
        afterSaved: async () => { if (await refreshAcknowledgedViews()) refreshRenderedView(); },
    });

    saveBtn.addEventListener('click', async () => {
        if (contentSaving) return;
        if (isRouterRunning()) {
            // @ts-ignore
            toastr.warning('Agent is running — wait for it to finish before saving.', 'Lorebook Agent');
            return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = '…';
        const ok = await saveNpcContent(textarea.value);
        if (ok && await refreshAcknowledgedViews()) {
            // @ts-ignore
            toastr.success('Entry saved.', 'Lorebook Agent');
            const newHtml = renderEntrySections();
            sectionsDiv.innerHTML = newHtml || `<div style="font-size:14px;color:var(--SmartThemeBodyColor, inherit);opacity:0.5;font-style:italic;padding:16px 0;">No structured sections found. Click Edit Text to add content.</div>`;
            editPane.style.display = 'none';
            viewPane.style.display = 'block';
        }
        saveBtn.disabled = false;
        saveBtn.textContent = '💾 Save';
    });

    // Show popup with DOM element (upstream approach)

    const popup = new Popup(popupDom, POPUP_TYPE.TEXT, '', { okButton: 'Close', cancelButton: false, wide: true, large: true });
    popup.onClosing = async () => {
        if (contentSaving) return false;
        if (editPane.style.display === 'none' || textarea.value === (item.content || '')) return true;
        if (isRouterRunning()) { toastr.warning('Agent is running — wait for it to finish before saving.', 'Lorebook Agent'); return false; }
        const ok = await saveNpcContent(textarea.value);
        if (!ok) return false;
        if (await refreshAcknowledgedViews()) toastr.success('Entry saved.', 'Lorebook Agent');
        return true;
    };
    await popup.show();

}

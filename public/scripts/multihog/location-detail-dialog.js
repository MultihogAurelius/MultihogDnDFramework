import { Popup, POPUP_TYPE } from '../popup.js';
import { substituteParams } from '../../script.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { stripDungeonMapSection } from '../extensions/multihog/dungeon-reality.js';
import { normalizeLocationPath, resolveLocationImageWithMeta } from '../extensions/multihog/portraits.js';
import { showLocationImageSettingsMenu } from './visual-settings-dialogs.js';
import { isLorebookTaskRunning as isRouterRunning } from '../chat-submission-service.js';
import { readVisualState } from './visual-state.js';
import { renderSectionsHtml } from './card-sections-view.js';
import { refreshAgentManifestNow } from './agent-view-refresh.js';
import { renderActiveLoreView } from './active-lore-view.js';
import { isManifestEntryCurrent } from './manifest-entry-controller.js';
import { readCampaignLoreEditEntry, readManifestPinTarget } from './lore-catalog.js';
import { createManifestEntryActions } from '../extensions/multihog/src/ui/panel/manifest-entry-actions.js';

const substituteDisplayMacros = text => text ? substituteParams(text) : text;
const entryActions = createManifestEntryActions({ refreshManifest: refreshAgentManifestNow, renderRouter: renderActiveLoreView });

export const getLocationDescription = (content) => {
    if (!content) return '';
    const cleanContent = stripDungeonMapSection(content).replace(/\[\/?CORE\]/gi, '');
    const coreMatch = cleanContent.match(/(?:^|\n)\s*(?:\[CORE\])?\s*([\s\S]*?)(?=\n\s*(?:Atmosphere|Notable Features|History|Connections|Dangers|Resources):|$)/i);
    if (coreMatch?.[1]?.trim()) {
        return substituteDisplayMacros(coreMatch[1].trim().substring(0, 260));
    }
    const lines = cleanContent.split('\n').map(l => l.trim())
        .filter(l => l && !/^\[ID:/i.test(l));
    return substituteDisplayMacros(lines.slice(0, 2).join(' ').substring(0, 260));
};

export async function showLocationDetail(item, fullPath) {

    if (readManifestPinTarget(item) && !isManifestEntryCurrent(item)) {
        toastr.error('The campaign changed. Reopen this location.', 'Location unavailable');
        return;
    }
    try {
        item = await readCampaignLoreEditEntry(item?.id, 'LOC');
        if (!item || !isManifestEntryCurrent(item)) throw new Error('The location is no longer available in this campaign.');
    } catch (error) { toastr.error(error.message, 'Location unavailable'); return; }
    const s = readVisualState();
    let saving = false;
    let editingAvailable = true;

    const normPath = normalizeLocationPath(fullPath || item.label);
    const imageMeta = resolveLocationImageWithMeta(normPath, item.id);
    const portraitSrc = imageMeta.src;
    const hideImage = !s.locationImages;

    const renderLocPopupHeroInner = (src) => {
        const imgOrPlaceholder = src
            ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(normPath)}">`
            : `<div class="rt-loc-hero-placeholder">🗺️</div>`;
        return `${imgOrPlaceholder}<div class="rt-loc-image-gen-overlay" title="${src ? 'Manage image' : 'Generate image'}" style="font-size:28px;">${src ? '⚙️' : '🎨'}</div>`;
    };

    const breadcrumb = normPath.split(' :: ').map(seg => escapeHtml(seg)).join(' <span style="opacity:0.45;">›</span> ');
    const desc = getLocationDescription ? getLocationDescription(item.content) : '';
    const sectionsInitialHtml = renderSectionsHtml(item.content, false, { fields: item.fields })
        || `<div style="font-size:13px;color:var(--SmartThemeBodyColor, inherit);opacity:0.55;font-style:italic;">${escapeHtml(desc) || 'No structured sections found.'}</div>`;

    const activeStyle = item.is_active
        ? 'background:rgba(0,255,170,0.12);color:#00ffaa;border:1px solid rgba(0,255,170,0.25);'
        : 'background:var(--SmartThemeBorderColor, rgba(128,128,128,0.1));color:var(--SmartThemeBodyColor, inherit);opacity:0.65;border:1px solid var(--SmartThemeBorderColor, rgba(128,128,128,0.2));';
    const activeLabel = item.is_active ? '● Active' : '○ Inactive';

    const popupDom = document.createElement('div');
    popupDom.className = 'rt-loc-popup-root';
    popupDom.innerHTML = `
                                    ${hideImage ? '' : `<div class="rt-loc-popup-hero-wrap">${renderLocPopupHeroInner(portraitSrc)}</div>`}
                                    <div class="rt-loc-popup-header">
    <div class="rt-loc-popup-breadcrumb">${breadcrumb}</div>
    <div class="rt-loc-popup-title-row">
        <div class="rt-loc-popup-title">${escapeHtml(normPath.split(' :: ').pop() || normPath)}</div>
        <div class="rt-loc-popup-actions">
            <button class="rt-loc-popup-edit-btn menu_button" style="font-size:12px;padding:4px 12px;">✏️ Edit Text</button>
        </div>
    </div>
    <span class="rt-loc-popup-status" style="${activeStyle}">${activeLabel}</span>
                                    </div>
                                    <div class="rt-loc-popup-body">
    <div class="rt-loc-popup-view">
        <div class="rt-loc-popup-sections">${sectionsInitialHtml}</div>
    </div>
    <div class="rt-loc-popup-edit" style="display:none;flex-direction:column;gap:10px;">
        <textarea class="rt-loc-popup-textarea" spellcheck="false" style="width:100%;min-height:360px;box-sizing:border-box;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.3));color:var(--SmartThemeBodyColor, inherit);border:1px solid rgba(94,184,212,0.35);border-radius:8px;padding:12px;font-family:monospace;font-size:13px;line-height:1.6;resize:vertical;"></textarea>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button class="rt-loc-popup-cancel-btn menu_button" style="font-size:12px;padding:5px 14px;">Cancel</button>
            <button class="rt-loc-popup-save-btn menu_button" style="font-size:12px;padding:5px 18px;background:rgba(94,184,212,0.2);border-color:rgba(94,184,212,0.5);color:#5eb8d4;font-weight:bold;">💾 Save</button>
        </div>
    </div>
                                    </div>`;

    const heroWrap = popupDom.querySelector('.rt-loc-popup-hero-wrap');
    const viewPane = popupDom.querySelector('.rt-loc-popup-view');
    const editPane = popupDom.querySelector('.rt-loc-popup-edit');
    const textarea = /** @type {HTMLTextAreaElement} */ (popupDom.querySelector('.rt-loc-popup-textarea'));
    const editBtn = popupDom.querySelector('.rt-loc-popup-edit-btn');
    const cancelBtn = popupDom.querySelector('.rt-loc-popup-cancel-btn');
    const saveBtn = /** @type {HTMLButtonElement} */ (popupDom.querySelector('.rt-loc-popup-save-btn'));

    if (heroWrap) {
        heroWrap.addEventListener('click', async (e) => {
            e.stopPropagation();
            const refreshPopupHero = () => {
                const meta = resolveLocationImageWithMeta(normPath, item.id);
                heroWrap.innerHTML = renderLocPopupHeroInner(meta.src);
                void refreshAgentManifestNow().catch(error => toastr.error(error.message, 'Location view refresh failed'));
            };
            await showLocationImageSettingsMenu(normPath, refreshPopupHero, stripDungeonMapSection(item.content || ''), { entryId: item.id });
        });
    }

    if (editBtn && viewPane && editPane && textarea) {
        editBtn.addEventListener('click', () => {
            if (!editingAvailable) return;
            textarea.value = item.content || '';
            viewPane.style.display = 'none';
            editPane.style.display = 'flex';
        });
        cancelBtn?.addEventListener('click', () => {
            editPane.style.display = 'none';
            viewPane.style.display = 'block';
        });
        saveBtn?.addEventListener('click', async () => {
            if (saving) return;
            if (isRouterRunning()) {
                toastr.warning('Agent is running — wait for it to finish before saving.', 'Lorebook Agent');
                return;
            }
            const content = textarea.value;
            saving = true;
            let committed = false;
            try {
                await entryActions.edit(saveBtn, item, { content }, { controls: [textarea, cancelBtn],
                    message: 'Location entry saved.', onCommitted: () => {
                        committed = true;
                        item.content = content;
                        editPane.style.display = 'none';
                        viewPane.style.display = 'block';
                        const sectionsDiv = popupDom.querySelector('.rt-loc-popup-sections');
                        if (sectionsDiv) {
                            sectionsDiv.innerHTML = renderSectionsHtml(item.content, false, { fields: item.fields })
                                || `<div style="font-size:13px;opacity:0.55;font-style:italic;">${escapeHtml(getLocationDescription(item.content))}</div>`;
                        }
                    },
                });
                if (committed && isManifestEntryCurrent(item)) {
                    try {
                        const fresh = await readCampaignLoreEditEntry(item.id, 'LOC');
                        if (!fresh || !isManifestEntryCurrent(fresh)) throw new Error('The location changed after saving.');
                        item = fresh;
                    } catch (error) {
                        editingAvailable = false;
                        editBtn.disabled = true;
                        saveBtn.disabled = true;
                        toastr.warning('The location was saved. Reopen it before editing again.', 'Location saved; inspection unavailable');
                    }
                }
            } finally { saving = false; }
        });
    }

    const popup = new Popup(popupDom, POPUP_TYPE.TEXT, '', {
        okButton: 'Close', cancelButton: false, wide: true, large: true,
    });
    popup.onClosing = () => !saving;
    await popup.show();

}

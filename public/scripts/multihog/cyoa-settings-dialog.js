import { Popup, POPUP_TYPE, POPUP_RESULT as PR } from '../popup.js';
import { applySettingsThemeToPopup } from '../extensions/multihog/src/ui/settings-popup.js';
import { buildCyoaPrompt, DEFAULT_CYOA_SLOTS, resolveCyoaChoiceMode } from '../extensions/multihog/constants.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { createCyoaConfigurationEditor } from './cyoa-configuration-editor.js';
import { CYOA_DEFAULTS, parseCyoaPresetExport } from './cyoa-configuration-contract.js';
import { readCyoaStyleSettings, updateCyoaStyle } from './cyoa-style.js';

const CYOA_SWATCH_STYLE = 'width:32px;height:22px;flex-shrink:0;border-radius:4px;border:1px solid currentColor;cursor:pointer;';

function escapeCyoaSlotAttribute(value) {
    return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildCyoaSlotInput(type, slot = {}) {
    if (type === 'custom') {
        const text = slot.text || [slot.left, slot.right].filter(Boolean).join(' ');
        return `<input type="text" class="text_pole cyoa-slot-custom-text" placeholder="Entire choice text…" value="${escapeCyoaSlotAttribute(text)}" style="width:100%;font-size:11px;height:24px;padding:2px 6px;box-sizing:border-box;" />`;
    }
    const placeholder = type === 'trait' ? 'Ability name (e.g. Illithid) — optional'
        : type === 'prefix' ? 'Label (e.g. [Attack] or [Timeskip])' : '';
    return `<input type="text" class="text_pole cyoa-slot-label" placeholder="${placeholder}" value="${escapeCyoaSlotAttribute(slot.label)}" style="width:100%;font-size:11px;height:24px;padding:2px 6px;box-sizing:border-box;" />`;
}

function buildCyoaSlotRow(slot, idx) {
    const slotType = slot.type === 'roll' ? 'narrative' : slot.type;
    const typeOpts = [
        ['narrative', '🌀 Narrative-Decided'],
        ['normal',    '💬 Normal'],
        ['trait',     '⚡ Trait/Ability'],
        ['prefix',    '🏷️ Prefix'],
        ['custom',    'User-defined'],
    ].map(([v, l]) => `<option value="${v}"${slotType === v ? ' selected' : ''}>${l}</option>`).join('');

    const hasInput = slotType === 'trait' || slotType === 'prefix' || slotType === 'custom';

    return `<div class="cyoa-slot-row" data-slot="${escapeCyoaSlotAttribute(JSON.stringify(slot))}" data-idx="${idx}" style="display:flex;align-items:center;gap:5px;margin-bottom:5px;">
        <span style="width:20px;text-align:right;font-size:11px;opacity:0.5;flex-shrink:0;">${idx + 1}.</span>
        <select class="text_pole cyoa-slot-type" style="width:145px;font-size:11px;height:24px;padding:2px 4px;flex-shrink:0;">${typeOpts}</select>
        <div class="cyoa-slot-input" style="flex:1;display:${hasInput ? 'block' : 'none'}">
            ${buildCyoaSlotInput(slotType, slot)}
        </div>
        <button class="cyoa-slot-del" style="background:rgba(200,50,50,0.15);border:1px solid rgba(200,50,50,0.4);border-radius:4px;color:rgba(255,120,120,0.9);font-size:11px;padding:1px 7px;cursor:pointer;flex-shrink:0;" title="Remove slot">×</button>
    </div>`;
}

function readSlotsFromPopup(container) {
    return Array.from(container.querySelectorAll('.cyoa-slot-row')).map(row => {
        const original = JSON.parse(row.dataset.slot || '{}');
        delete original.label; delete original.text;
        let type  = row.querySelector('.cyoa-slot-type').value;
        if (type === 'roll') type = 'narrative';
        if (type === 'custom') {
            const text = row.querySelector('.cyoa-slot-custom-text')?.value?.trim() || '';
            return { ...original, type, ...(text ? { text } : {}) };
        }
        const label = row.querySelector('.cyoa-slot-label')?.value?.trim() || '';
        return { ...original, type, ...(label ? { label } : {}) };
    });
}

function readConfigFromPopup(popupEl) {
    return {
        slots:        readSlotsFromPopup(popupEl),
        choiceMode:   popupEl.querySelector('#cyoa-choice-mode')?.value ?? 'narrative',
        useDcInChoices: popupEl.querySelector('#cyoa-use-dc')?.checked !== false,
        useEmojis:    !!popupEl.querySelector('#cyoa-use-emojis')?.checked,
        useXmlTag:    !!popupEl.querySelector('#cyoa-use-xml')?.checked,
        useButtonTags: !!popupEl.querySelector('#cyoa-use-buttons')?.checked,
    };
}

function regeneratePromptPreview(popupEl) {
    const ta = popupEl.querySelector('#cyoa-prompt-textarea');
    if (!ta) return;
    ta.value = buildCyoaPrompt(readConfigFromPopup(popupEl));
}


/** @param {Record<string, any>} cfg */
function buildCyoaStylePreviewHtml(cfg) {
    const st = readCyoaStyleSettings(cfg);
    return `<div style="border-left:${st.choiceStripe};padding-left:${st.choicePadding};"><div style="display:block;width:100%;text-align:left;padding:6px 10px;border-radius:5px;border:1px solid ${st.borderColor};${st.rollStripe ? `border-left:${st.rollStripe};` : ''}background:${st.bg};color:${st.textColor};font-size:12px;line-height:1.4;cursor:default;">
        3. Slip along the hull's shadows — <span style="color:${st.mechColor};background:${st.mechBg};border-radius:3px;padding:0 4px;font-family:ui-monospace,monospace;">[Stealth (<span style="color:${st.modColor};">(+6)</span> <span style="color:${st.dcColor};">DC 14</span>)]</span>
    </div>
    <div style="margin-top:5px;font-size:11px;opacity:0.75;">1. <span style="color:${st.tagColor};font-weight:600;">[Attack]</span> Swing the sword</div></div>`;
}

/** @param {ParentNode} dlg */
function readCyoaStyleFromDialog(dlg) {
    const useThemeText = !!dlg.querySelector('#cyoa-text-theme')?.checked;
    const borderCustom = !!dlg.querySelector('#cyoa-border-custom')?.checked;
    const accentCustom = !!dlg.querySelector('#cyoa-accent-custom')?.checked;
    const mechAccentCustom = !!dlg.querySelector('#cyoa-mech-accent-custom')?.checked;
    return {
        buttonColor: dlg.querySelector('#cyoa-btn-color')?.value || CYOA_DEFAULTS.buttonColor,
        buttonOpacity: (parseInt(dlg.querySelector('#cyoa-btn-opacity')?.value ?? Math.round(CYOA_DEFAULTS.buttonOpacity * 100), 10) / 100),
        buttonTextColor: useThemeText ? '' : (dlg.querySelector('#cyoa-text-color')?.value || ''),
        buttonBorderColor: borderCustom ? (dlg.querySelector('#cyoa-border-color')?.value || '') : '',
        choiceAccentColor: accentCustom ? (dlg.querySelector('#cyoa-accent-color')?.value || '') : '',
        mechColor: dlg.querySelector('#cyoa-mech-color')?.value || CYOA_DEFAULTS.mechColor,
        mechBgColor: dlg.querySelector('#cyoa-mech-bg-color')?.value || '',
        mechBgOpacity: (parseInt(dlg.querySelector('#cyoa-mech-bg-opacity')?.value ?? Math.round(CYOA_DEFAULTS.mechBgOpacity * 100), 10) / 100),
        dcColor: dlg.querySelector('#cyoa-dc-color')?.value || CYOA_DEFAULTS.dcColor,
        modColor: dlg.querySelector('#cyoa-mod-color')?.value || CYOA_DEFAULTS.modColor,
        tagColor: dlg.querySelector('#cyoa-tag-color')?.value || CYOA_DEFAULTS.tagColor,
        mechAccentColor: mechAccentCustom ? (dlg.querySelector('#cyoa-mech-accent-color')?.value || '') : '',
    };
}

/** @param {ParentNode} dlg */
function refreshCyoaStylePreview(dlg) {
    const preview = dlg.querySelector('#cyoa-style-preview');
    if (!preview) return;
    preview.innerHTML = buildCyoaStylePreviewHtml(readCyoaStyleFromDialog(dlg));
    const hex = dlg.querySelector('#cyoa-btn-color')?.value || CYOA_DEFAULTS.buttonColor;
    const pct = parseInt(dlg.querySelector('#cyoa-btn-opacity')?.value ?? Math.round(CYOA_DEFAULTS.buttonOpacity * 100), 10);
    const label = dlg.querySelector('#cyoa-btn-opacity-label');
    const mechanicsOpacity = dlg.querySelector('#cyoa-mech-bg-opacity-label');
    if (mechanicsOpacity) mechanicsOpacity.textContent = `${dlg.querySelector('#cyoa-mech-bg-opacity').value}%`;
    for (const color of dlg.querySelectorAll('button[data-cyoa-color]')) {
        color.style.backgroundColor = color.value;
    }
    const swatch = dlg.querySelector('#cyoa-btn-preview');
    if (label) label.textContent = `${pct}%`;
    if (swatch) swatch.style.background = hex + Math.round(pct / 100 * 255).toString(16).padStart(2, '0');
}

function wireCyoaColorEditor(dlg) {
    const picker = dlg.querySelector('#cyoa-color-editor');
    if (!picker) return;
    const hex = dlg.querySelector('#cyoa-color-hex');
    const channels = [...picker.querySelectorAll('[data-cyoa-channel]')];
    let activeSwatch;

    function syncChannels(value) {
        channels.forEach((channel, i) => {
            const offset = 1 + i * 2;
            channel.value = parseInt(value.slice(offset, offset + 2), 16);
            channel.nextElementSibling.value = channel.value;
        });
    }

    function applyColor(value) {
        if (!activeSwatch || activeSwatch.disabled) return;
        activeSwatch.value = value;
        syncChannels(value);
        refreshCyoaStylePreview(dlg);
    }

    dlg.addEventListener('click', event => {
        const swatch = event.target.closest('button[data-cyoa-color]');
        if (!swatch || swatch.disabled) return;
        activeSwatch = swatch;
        hex.value = swatch.value;
        syncChannels(swatch.value);
        dlg.querySelector('#cyoa-color-label').textContent = swatch.getAttribute('aria-label');
        picker.hidden = false;
        dlg.querySelector('#cyoa-preview-area').scrollIntoView({ block: 'start' });
        hex.focus({ preventScroll: true });
        hex.select();
    });

    picker.addEventListener('input', event => {
        if (event.target === hex) {
            if (/^#[0-9a-f]{6}$/i.test(hex.value)) applyColor(hex.value);
            return;
        }
        hex.value = '#' + channels.map(channel => Number(channel.value).toString(16).padStart(2, '0')).join('');
        applyColor(hex.value);
    });
    hex.addEventListener('blur', () => {
        if (activeSwatch) hex.value = activeSwatch.value;
    });

    const done = dlg.querySelector('#cyoa-close-color');
    function closePicker(returnFocus) {
        picker.hidden = true;
        if (returnFocus) activeSwatch?.focus();
        activeSwatch = undefined;
    }

    done.addEventListener('click', () => closePicker(true));
    picker.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closePicker(true);
    });
    dlg.addEventListener('change', () => {
        if (activeSwatch?.disabled) closePicker(false);
    });
    dlg.querySelector('#cyoa-colors-reset').addEventListener('click', () => closePicker(false));
}

const CYOA_PRESET_EXPORT_FORMAT = 'multihog-cyoa-preset';

function escapeCyoaPresetHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function refreshCyoaPresetSelect(dlg, editor, selectedName = '') {
    const select = dlg?.querySelector('#cyoa-preset-select');
    if (!select) return;
    const presets = editor.read().presets || {};
    select.innerHTML = '<option value="">-- Select Preset --</option>'
        + Object.keys(presets).map(name => `<option value="${escapeCyoaPresetHtml(name)}" ${name === selectedName ? 'selected' : ''}>${escapeCyoaPresetHtml(name)}</option>`).join('');
}

function showCyoaPresetExportPopup(presetName, visibleSlots = null) {
    // Export the rows currently visible in the editor. This includes unsaved
    // Prefix/Trait text, rather than exporting an older stored snapshot.
    const slots = visibleSlots;
    if (!presetName || !Array.isArray(slots)) {
        toastr.warning('Select a preset to export first.', 'CYOA');
        return;
    }
    const json = JSON.stringify({
        format: CYOA_PRESET_EXPORT_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        name: presetName,
        slots,
    }, null, 2);
    const escapedJson = escapeCyoaPresetHtml(json);
    const popup = new Popup(`
        <div style="display:flex;flex-direction:column;gap:8px;min-width:360px;">
            <div style="font-size:12px;opacity:0.75;">This exports the selected preset, “${escapeCyoaPresetHtml(presetName)}”. Share the JSON or import it on another installation.</div>
            <textarea id="cyoa-preset-export-json" readonly rows="12" class="text_pole" style="font-family:monospace;font-size:11px;resize:vertical;width:100%;">${escapedJson}</textarea>
            <div style="display:flex;gap:8px;">
                <button id="cyoa-preset-export-copy" class="menu_button interactable" style="flex:1;"><i class="fa-solid fa-copy"></i> Copy to Clipboard</button>
                <button id="cyoa-preset-export-download" class="menu_button interactable" style="flex:1;"><i class="fa-solid fa-file-download"></i> Export .json</button>
            </div>
        </div>`, POPUP_TYPE.CONFIRM, '', { okButton: 'Done', cancelButton: false });
    applySettingsThemeToPopup(popup);
        popup.dlg.querySelector('#cyoa-preset-export-copy')?.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(json);
                toastr.success(`CYOA preset "${presetName}" copied to clipboard!`, 'CYOA');
            } catch (err) {
                console.error('[RPG Tracker] CYOA preset clipboard copy failed:', err);
                toastr.error('Could not copy automatically. Please select the text manually.', 'CYOA');
            }
        });
        popup.dlg.querySelector('#cyoa-preset-export-download')?.addEventListener('click', () => {
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            const safeName = presetName.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'preset';
            link.href = url;
            link.download = `multihog_cyoa_preset_${safeName}.json`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
        });
    void popup.show();
}

async function importCyoaPresets(editor, saveOperation) {
    const popup = new Popup('<div style="min-width:360px;">Paste an exported CYOA preset.<textarea id="cyoa-preset-import-json" rows="12" class="text_pole" style="width:100%;font-family:monospace;"></textarea></div>',
        POPUP_TYPE.CONFIRM, '', { okButton: 'Import', cancelButton: 'Cancel' });
    applySettingsThemeToPopup(popup);
    const field = popup.dlg.querySelector('#cyoa-preset-import-json');
    const result = await popup.show();
    if ((result !== PR.YES && result !== 1) || !field.value.trim() || !editor.isCurrent()) return null;
    const operation = parseCyoaPresetExport(field.value);
    const saved = await saveOperation(operation);
    if (!saved) return null;
    toastr.success('CYOA preset imported!', 'CYOA');
    return { name: saved.name, slots: editor.read().presets[saved.name] };
}

export async function showCyoaSettingsPopup({ visualsOnly = false } = {}) {
    let editor;
    try { editor = await createCyoaConfigurationEditor(); }
    catch (error) { toastr.error(error.message, 'CYOA editor unavailable'); return; }
    const cfg = editor.read();
    const choiceMode = resolveCyoaChoiceMode(cfg);

    const slots = (Array.isArray(cfg.slots) && cfg.slots.length ? cfg.slots : DEFAULT_CYOA_SLOTS)
        .map((sl) => (sl?.type === 'roll' ? { ...sl, type: 'narrative' } : sl));
    const checked = (v) => v !== false ? 'checked' : '';

    const initialPrompt = (cfg.useCustomPrompt && cfg.customPromptText?.trim())
        ? cfg.customPromptText.trim()
        : buildCyoaPrompt(cfg);

    const currentSlotsStr = JSON.stringify(slots);
    const presetMatches = Object.entries(cfg.presets || {}).find(([k, v]) => JSON.stringify(v) === currentSlotsStr);
    const activePreset = presetMatches ? presetMatches[0] : '';

    const html = `
    <div style="font-family:inherit;max-width:560px;min-width:min(380px, 78vw);max-height:80vh;overflow-y:auto;overflow-x:hidden;padding-right:4px;box-sizing:border-box;">
        <div style="font-size:15px;font-weight:bold;margin-bottom:10px;color:var(--SmartThemeBodyColor, #eee);">${visualsOnly ? 'CYOA Appearance' : '⚙️ CYOA Mode Settings'}</div>
        ${visualsOnly ? '' : `
        <div style="margin-bottom:14px;padding:8px 10px;border-radius:6px;background:rgba(120,80,220,0.12);border:1px solid rgba(120,80,220,0.35);font-size:11.5px;line-height:1.45;color:var(--SmartThemeBodyColor,#eee);">
            <div style="opacity:0.9;">With <b>Use DC in choices</b> enabled, choice DCs are set before the next RNG Queue is revealed. With it disabled, <b>RollTheDice</b> can resolve checks after the player selects a choice.</div>
        </div>

        <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:12px;">
            Choice generation
            <select id="cyoa-choice-mode" class="text_pole" style="flex:1;">
                <option value="narrative" ${choiceMode === 'narrative' ? 'selected' : ''}>Narrative-decided choices</option>
                <option value="custom" ${choiceMode === 'custom' ? 'selected' : ''}>Custom</option>
            </select>
        </label>
        <label id="cyoa-narrative-count" ${choiceMode === 'custom' ? 'hidden' : ''} style="font-size:12px;">
            Number of choices <input type="number" id="cyoa-choice-count" class="text_pole" min="1" max="32" value="${slots.length}" style="width:60px;" />
        </label>
        <div id="cyoa-custom-slots" ${choiceMode === 'custom' ? '' : 'hidden'}>
        <div style="font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Presets</div>
        <div style="display:flex;gap:5px;margin-bottom:12px;align-items:center;">
            <button id="cyoa-reset-slots" style="background:rgba(200,150,50,0.15);border:1px solid rgba(200,150,50,0.4);border-radius:4px;color:var(--SmartThemeBodyColor,#eee);padding:2px 8px;cursor:pointer;font-size:11px;" title="Reset all slots to default configuration">↺</button>
            <select id="cyoa-preset-select" class="text_pole" style="flex:1;font-size:11px;height:24px;">
                <option value="">-- Select Preset --</option>
                ${Object.keys(cfg.presets || {}).map(k => `<option value="${k}" ${k === activePreset ? 'selected' : ''}>${k}</option>`).join('')}
            </select>
            <button id="cyoa-preset-save" style="background:rgba(120,80,220,0.15);border:1px solid rgba(120,80,220,0.4);border-radius:4px;color:var(--SmartThemeBodyColor,#eee);padding:2px 8px;cursor:pointer;font-size:11px;" title="Save over the selected preset">💾 Save</button>
            <button id="cyoa-preset-save-as" style="background:rgba(120,80,220,0.15);border:1px solid rgba(120,80,220,0.4);border-radius:4px;color:var(--SmartThemeBodyColor,#eee);padding:2px 8px;cursor:pointer;font-size:11px;" title="Save current slots as a new preset">Save As…</button>
            <button id="cyoa-preset-export" style="background:rgba(70,150,220,0.15);border:1px solid rgba(70,150,220,0.4);border-radius:4px;color:var(--SmartThemeBodyColor,#eee);padding:2px 8px;cursor:pointer;font-size:11px;" title="Export selected CYOA preset">📤</button>
            <button id="cyoa-preset-import" style="background:rgba(70,150,220,0.15);border:1px solid rgba(70,150,220,0.4);border-radius:4px;color:var(--SmartThemeBodyColor,#eee);padding:2px 8px;cursor:pointer;font-size:11px;" title="Import one CYOA preset">📥</button>
            <button id="cyoa-preset-del" style="background:rgba(200,50,50,0.15);border:1px solid rgba(200,50,50,0.4);border-radius:4px;color:rgba(255,120,120,0.9);padding:2px 8px;cursor:pointer;font-size:11px;" title="Delete selected preset">🗑️ Del</button>
        </div>

        <div style="font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Choice Slots</div>
        <div id="cyoa-slot-list" style="max-height:230px;overflow-y:auto;padding-right:4px;">
            ${slots.map((sl, i) => buildCyoaSlotRow(sl, i)).join('')}
        </div>
        <button id="cyoa-add-slot" style="margin-top:6px;width:100%;background:rgba(120,80,220,0.15);border:1px dashed rgba(120,80,220,0.5);border-radius:5px;color:var(--SmartThemeBodyColor,#eee);padding:4px 0;cursor:pointer;font-size:12px;">+ Add Choice</button>
        </div>

        <div style="margin-top:14px;font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Format Options</div>
        <div style="display:flex;flex-direction:column;gap:5px;padding-left:4px;">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="cyoa-use-dc" ${checked(cfg.useDcInChoices)} /> Use DC in choices
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="cyoa-use-emojis" ${checked(cfg.useEmojis)} /> Use fitting emojis
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="cyoa-use-xml" ${checked(cfg.useXmlTag)} /> <span>Wrap in &lt;choices&gt; XML tag <span title="Allows you to apply custom CSS styling to change how your choices block looks if you prefer" class="fa-solid fa-circle-question" style="opacity:0.5;cursor:help;margin-left:4px;"></span></span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="cyoa-use-buttons" ${checked(cfg.useButtonTags)} /> <span>Clickable Choices <span title="Click choices to automatically send them using &lt;button&gt; functions" class="fa-solid fa-circle-question" style="opacity:0.5;cursor:help;margin-left:4px;"></span></span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;">
                <input type="checkbox" id="cyoa-strip-old-prompt" ${checked(cfg.stripOldChoicesFromPrompt)} /> <span>Keep only T-1 through T-4 choices in AI context <span title="Keeps the four newest completed &lt;choices&gt; blocks as fresh examples for the AI, and removes only T-5 and older choice blocks from the outgoing prompt. Every choice remains visible and clickable in chat." class="fa-solid fa-circle-question" style="opacity:0.5;cursor:help;margin-left:4px;"></span></span>
            </label>
        </div>

        `}
        <div id="cyoa-preview-area" style="margin-top:10px;">
            <div style="font-size:11px;margin-bottom:4px;">Live preview</div>
            <div id="cyoa-style-preview"></div>
            <fieldset id="cyoa-color-editor" hidden style="margin:8px 0;padding:6px 10px;">
                <legend id="cyoa-color-label"></legend>
                <label>Hex <input id="cyoa-color-hex" class="text_pole" type="text" size="8" maxlength="7" spellcheck="false" style="width:auto;" /></label>
                ${['Red', 'Green', 'Blue'].map(channel => `<label style="display:grid;grid-template-columns:4em 1fr 3em;align-items:center;">
                    ${channel} <input type="range" min="0" max="255" data-cyoa-channel /><output></output>
                </label>`).join('')}
                <button type="button" id="cyoa-close-color" class="menu_button">Done</button>
            </fieldset>
        </div>

        <div style="margin-top:14px;font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Button Appearance</div>
        <div style="display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:6px;background:rgba(0,0,0,0.15);border:1px solid rgba(255,255,255,0.06);">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;">
                <span style="min-width:92px;opacity:0.85;">Background</span>
                <button type="button" data-cyoa-color aria-label="Button background" id="cyoa-btn-color" value="${cfg.buttonColor || CYOA_DEFAULTS.buttonColor}" style="${CYOA_SWATCH_STYLE}"></button>
                <input type="range" id="cyoa-btn-opacity" min="0" max="100" value="${Math.round((cfg.buttonOpacity ?? CYOA_DEFAULTS.buttonOpacity) * 100)}" style="flex:1;min-width:70px;max-width:110px;accent-color:rgba(120,80,220,0.8);" />
                <span id="cyoa-btn-opacity-label" style="font-size:10px;opacity:0.6;min-width:28px;">${Math.round((cfg.buttonOpacity ?? CYOA_DEFAULTS.buttonOpacity) * 100)}%</span>
                <span id="cyoa-btn-preview" style="display:inline-block;width:24px;height:18px;border-radius:3px;border:1px solid rgba(255,255,255,0.25);background:${cfg.buttonColor || CYOA_DEFAULTS.buttonColor};"></span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;">
                <span style="min-width:92px;opacity:0.85;">Text colour</span>
                <button type="button" data-cyoa-color aria-label="Button text" id="cyoa-text-color" value="${cfg.buttonTextColor || '#e8e8e8'}" style="${CYOA_SWATCH_STYLE}" ${cfg.buttonTextColor ? '' : 'disabled'}></button>
                <label style="display:flex;align-items:center;gap:4px;font-size:11px;opacity:0.8;cursor:pointer;"><input type="checkbox" id="cyoa-text-theme" ${cfg.buttonTextColor ? '' : 'checked'} /> Theme default</label>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;">
                <span style="min-width:92px;opacity:0.85;">Border</span>
                <input type="checkbox" id="cyoa-border-custom" ${cfg.buttonBorderColor ? 'checked' : ''} />
                <button type="button" data-cyoa-color aria-label="Button border" id="cyoa-border-color" value="${cfg.buttonBorderColor || '#7850dc'}" style="${CYOA_SWATCH_STYLE}" ${cfg.buttonBorderColor ? '' : 'disabled'}></button>
                <span style="font-size:10px;opacity:0.55;">Custom border colour</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;">
                <span style="min-width:92px;opacity:0.85;">Choice stripe</span>
                <input type="checkbox" id="cyoa-accent-custom" ${cfg.choiceAccentColor ? 'checked' : ''} />
                <button type="button" data-cyoa-color aria-label="Choice accent" id="cyoa-accent-color" value="${cfg.choiceAccentColor || '#7850dc'}" style="${CYOA_SWATCH_STYLE}" ${cfg.choiceAccentColor ? '' : 'disabled'}></button>
                <span style="font-size:10px;opacity:0.55;">Left accent on choice block</span>
            </label>
        </div>

        <div style="margin-top:14px;font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Bracket Highlights</div>
        <div style="display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:6px;background:rgba(0,0,0,0.15);border:1px solid rgba(255,255,255,0.06);">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;"><span style="min-width:92px;opacity:0.85;">Mechanics text</span><button type="button" data-cyoa-color aria-label="Mechanics text" id="cyoa-mech-color" value="${cfg.mechColor || CYOA_DEFAULTS.mechColor}" style="${CYOA_SWATCH_STYLE}"></button></label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;"><span style="min-width:92px;opacity:0.85;">Mechanics background</span><button type="button" data-cyoa-color aria-label="Mechanics background" id="cyoa-mech-bg-color" value="${cfg.mechBgColor || cfg.mechColor || CYOA_DEFAULTS.mechColor}" style="${CYOA_SWATCH_STYLE}"></button><input type="range" id="cyoa-mech-bg-opacity" aria-label="Mechanics background opacity" min="0" max="100" value="${Math.round((cfg.mechBgOpacity ?? CYOA_DEFAULTS.mechBgOpacity) * 100)}" style="flex:1;max-width:120px;accent-color:rgba(255,180,60,0.85);" /><span id="cyoa-mech-bg-opacity-label" style="font-size:10px;opacity:0.6;min-width:28px;">${Math.round((cfg.mechBgOpacity ?? CYOA_DEFAULTS.mechBgOpacity) * 100)}%</span></label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;"><span style="min-width:92px;opacity:0.85;">DC / vs AC</span><button type="button" data-cyoa-color aria-label="DC / vs AC" id="cyoa-dc-color" value="${cfg.dcColor || CYOA_DEFAULTS.dcColor}" style="${CYOA_SWATCH_STYLE}"></button></label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;"><span style="min-width:92px;opacity:0.85;">Modifiers</span><button type="button" data-cyoa-color aria-label="Modifiers" id="cyoa-mod-color" value="${cfg.modColor || CYOA_DEFAULTS.modColor}" style="${CYOA_SWATCH_STYLE}"></button></label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;"><span style="min-width:92px;opacity:0.85;">Prefix / trait</span><button type="button" data-cyoa-color aria-label="Prefix / trait" id="cyoa-tag-color" value="${cfg.tagColor || CYOA_DEFAULTS.tagColor}" style="${CYOA_SWATCH_STYLE}"></button></label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;"><span style="min-width:92px;opacity:0.85;">Roll accent</span><input type="checkbox" id="cyoa-mech-accent-custom" ${cfg.mechAccentColor ? 'checked' : ''} /><button type="button" data-cyoa-color aria-label="Roll accent" id="cyoa-mech-accent-color" value="${cfg.mechAccentColor || cfg.mechColor || '#ffb43c'}" style="${CYOA_SWATCH_STYLE}" ${cfg.mechAccentColor ? '' : 'disabled'}></button><span style="font-size:10px;opacity:0.55;">Left stripe on roll choices</span></label>
            <div style="display:flex;justify-content:flex-end;margin-top:2px;"><button type="button" id="cyoa-colors-reset" style="font-size:10px;background:none;border:1px solid rgba(255,255,255,0.18);border-radius:4px;color:inherit;padding:2px 8px;cursor:pointer;opacity:0.75;">Reset colours to default</button></div>
        </div>

        ${visualsOnly ? '' : `
        <div style="margin-top:14px;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:5px;">
                <span style="font-size:11px;font-weight:bold;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;">CYOA Prompt</span>
                <button id="cyoa-reset-prompt" style="font-size:11px;background:none;border:1px solid rgba(255,255,255,0.2);border-radius:4px;color:inherit;padding:2px 10px;cursor:pointer;opacity:0.7;" title="Regenerate from slots above">↺ Regenerate</button>
            </div>
            <div style="font-size:10px;opacity:0.5;margin-bottom:5px;">Live preview — edits are saved on Apply. Changing slots/format auto-regenerates.</div>
            <textarea id="cyoa-prompt-textarea" class="text_pole" rows="10" style="width:100%;font-size:11px;font-family:monospace;resize:vertical;background:rgba(0,0,0,0.3);box-sizing:border-box;">${escapeHtml(initialPrompt)}</textarea>
        </div>
        `}
    </div>`;

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, '', { okButton: 'Apply', cancelButton: 'Cancel' });
    applySettingsThemeToPopup(popup);

    // popup.dlg is the actual <dialog> element — available immediately after construction,
    // persists on the object even after ST removes the element from the document.
    const dlg = popup.dlg;
    refreshCyoaStylePreview(dlg);
    wireCyoaColorEditor(dlg);
    let saving = false;
    async function saveOperation(operation) {
        if (saving) throw new Error('Wait for the pending CYOA change.');
        saving = true;
        const controls = [...dlg.querySelectorAll('button')].map(node => [node, node.disabled]);
        controls.forEach(([node]) => { node.disabled = true; });
        try { const result = await editor.commit(operation); return result.detached ? null : result; }
        finally { saving = false; controls.forEach(([node, disabled]) => { node.disabled = disabled; }); }
    }

    // Wire up all interactivity directly on dlg — no requestAnimationFrame needed
    if (dlg) {
        dlg.addEventListener('change', (e) => {
            if (e.target.classList.contains('cyoa-slot-type')) {
                const row = e.target.closest('.cyoa-slot-row');
                if (!row) return;
                const t = e.target.value;
                const hasInput = t === 'trait' || t === 'prefix' || t === 'custom';
                const inputDiv = row.querySelector('.cyoa-slot-input');
                inputDiv.style.display = hasInput ? 'block' : 'none';
                if (hasInput) inputDiv.innerHTML = buildCyoaSlotInput(t);
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-text-theme') {
                const inp = dlg.querySelector('#cyoa-text-color');
                if (inp) inp.disabled = e.target.checked;
                refreshCyoaStylePreview(dlg);
            }
            if (e.target.id === 'cyoa-border-custom') {
                const inp = dlg.querySelector('#cyoa-border-color');
                if (inp) inp.disabled = !e.target.checked;
                refreshCyoaStylePreview(dlg);
            }
            if (e.target.id === 'cyoa-accent-custom') {
                const inp = dlg.querySelector('#cyoa-accent-color');
                if (inp) inp.disabled = !e.target.checked;
                refreshCyoaStylePreview(dlg);
            }
            if (e.target.id === 'cyoa-mech-accent-custom') {
                const inp = dlg.querySelector('#cyoa-mech-accent-color');
                if (inp) inp.disabled = !e.target.checked;
                refreshCyoaStylePreview(dlg);
            }
            if (e.target.id === 'cyoa-choice-mode') {
                const custom = e.target.value === 'custom';
                dlg.querySelector('#cyoa-custom-slots').hidden = !custom;
                dlg.querySelector('#cyoa-narrative-count').hidden = custom;
                dlg.querySelector('#cyoa-choice-count').value = readSlotsFromPopup(dlg).length;
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-choice-count') {
                const list = dlg.querySelector('#cyoa-slot-list');
                const rows = [...list.querySelectorAll('.cyoa-slot-row')];
                const count = Math.min(32, Math.max(1, Math.round(e.target.valueAsNumber || rows.length)));
                e.target.value = count;
                rows.slice(count).forEach(row => row.remove());
                for (let i = rows.length; i < count; i++) {
                    list.insertAdjacentHTML('beforeend', buildCyoaSlotRow({ type: 'narrative' }, i));
                }
                regeneratePromptPreview(dlg);
            }
            if (e.target.matches('#cyoa-use-emojis, #cyoa-use-xml, #cyoa-use-buttons, #cyoa-use-dc')) {
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-preset-select') {
                const name = e.target.value;
                if (!name) return;
                const pSlots = editor.read().presets?.[name];
                if (!pSlots) return;
                const list = dlg.querySelector('#cyoa-slot-list');
                list.innerHTML = pSlots.map((sl, i) => buildCyoaSlotRow(sl, i)).join('');
                regeneratePromptPreview(dlg);
            }
        });

        dlg.addEventListener('input', (e) => {
            if (e.target.classList.contains('cyoa-slot-label')
                || e.target.classList.contains('cyoa-slot-custom-text')) {
                regeneratePromptPreview(dlg);
            }
            if (e.target.matches('#cyoa-btn-opacity, #cyoa-mech-bg-opacity')) refreshCyoaStylePreview(dlg);
        });

        dlg.addEventListener('click', async (e) => {
            if (saving || !editor.isCurrent()) return;
            try {
            if (e.target.id === 'cyoa-colors-reset') {
                const setVal = (sel, val) => { const el = dlg.querySelector(sel); if (el) el.value = val; };
                const setChk = (sel, val) => { const el = dlg.querySelector(sel); if (el) el.checked = val; };
                const defaults = CYOA_DEFAULTS;
                const setOptionalColor = (selector, value, fallback) => {
                    setVal(selector, value || fallback);
                    dlg.querySelector(selector).disabled = !value;
                };
                setVal('#cyoa-btn-color', defaults.buttonColor);
                setVal('#cyoa-btn-opacity', Math.round(defaults.buttonOpacity * 100));
                setChk('#cyoa-text-theme', !defaults.buttonTextColor);
                setOptionalColor('#cyoa-text-color', defaults.buttonTextColor, '#e8e8e8');
                setChk('#cyoa-border-custom', !!defaults.buttonBorderColor);
                setOptionalColor('#cyoa-border-color', defaults.buttonBorderColor, '#7850dc');
                setChk('#cyoa-accent-custom', !!defaults.choiceAccentColor);
                setOptionalColor('#cyoa-accent-color', defaults.choiceAccentColor, '#7850dc');
                setVal('#cyoa-mech-color', defaults.mechColor);
                setVal('#cyoa-mech-bg-color', defaults.mechBgColor || defaults.mechColor);
                setVal('#cyoa-mech-bg-opacity', Math.round(defaults.mechBgOpacity * 100));
                setVal('#cyoa-dc-color', defaults.dcColor);
                setVal('#cyoa-mod-color', defaults.modColor);
                setVal('#cyoa-tag-color', defaults.tagColor);
                setChk('#cyoa-mech-accent-custom', !!defaults.mechAccentColor);
                setOptionalColor('#cyoa-mech-accent-color', defaults.mechAccentColor, defaults.mechColor);
                refreshCyoaStylePreview(dlg);
                return;
            }
            if (e.target.classList.contains('cyoa-slot-del')) {
                const list = dlg.querySelector('#cyoa-slot-list');
                if (list.querySelectorAll('.cyoa-slot-row').length <= 1) return;
                e.target.closest('.cyoa-slot-row').remove();
                list.querySelectorAll('.cyoa-slot-row').forEach((r, i) => {
                    r.dataset.idx = i;
                    r.querySelector('span').textContent = `${i + 1}.`;
                });
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-add-slot') {
                const list = dlg.querySelector('#cyoa-slot-list');
                list.insertAdjacentHTML('beforeend', buildCyoaSlotRow({ type: 'narrative' }, list.querySelectorAll('.cyoa-slot-row').length));
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-reset-slots') {
                if (!confirm('Reset all choice slots to the default configuration?')) return;
                const list = dlg.querySelector('#cyoa-slot-list');
                list.innerHTML = DEFAULT_CYOA_SLOTS.map((sl, i) => buildCyoaSlotRow(sl, i)).join('');
                regeneratePromptPreview(dlg);
                const sel = dlg.querySelector('#cyoa-preset-select');
                if (sel) sel.value = '';
            }
            if (e.target.id === 'cyoa-reset-prompt') {
                regeneratePromptPreview(dlg);
            }
            if (e.target.id === 'cyoa-preset-save') {
                const name = dlg.querySelector('#cyoa-preset-select')?.value;
                if (!name) {
                    toastr.warning('Select a preset to save, or use Save As… to create one.', 'CYOA');
                    return;
                }
                if (!await saveOperation({ type: 'preset-save', name, slots: readSlotsFromPopup(dlg), overwrite: true })) return;
                toastr.success(`Preset "${name}" updated!`, 'CYOA');
                refreshCyoaPresetSelect(dlg, editor, name);
            }
            if (e.target.id === 'cyoa-preset-save-as') {
                const name = prompt('Enter a name for this preset:')?.trim();
                if (!name) return;
                const overwrite = Object.hasOwn(editor.read().presets || {}, name);
                if (overwrite && !confirm(`Overwrite preset "${name}"?`)) return;
                if (!await saveOperation({ type: 'preset-save', name, slots: readSlotsFromPopup(dlg), overwrite })) return;
                toastr.success(`Preset "${name}" saved!`, 'CYOA');
                refreshCyoaPresetSelect(dlg, editor, name);
            }
            if (e.target.id === 'cyoa-preset-export') {
                showCyoaPresetExportPopup(
                    dlg.querySelector('#cyoa-preset-select')?.value,
                    readSlotsFromPopup(dlg),
                );
            }
            if (e.target.id === 'cyoa-preset-import') {
                const imported = await importCyoaPresets(editor, saveOperation);
                if (imported) {
                    refreshCyoaPresetSelect(dlg, editor, imported.name);
                    const list = dlg.querySelector('#cyoa-slot-list');
                    if (list) list.innerHTML = imported.slots.map((slot, index) => buildCyoaSlotRow(slot, index)).join('');
                    regeneratePromptPreview(dlg);
                }
            }
            if (e.target.id === 'cyoa-preset-del') {
                const sel = dlg.querySelector('#cyoa-preset-select');
                const name = sel?.value;
                if (!name) return;
                if (!confirm(`Delete preset "${name}"?`)) return;
                if (!await saveOperation({ type: 'preset-delete', name })) return;
                toastr.success('CYOA preset deleted!', 'CYOA');
                refreshCyoaPresetSelect(dlg, editor);
            }
            } catch (error) { if (editor.isCurrent()) toastr.error(error.message, 'CYOA was not saved'); }
        });
    }

    popup.onClosing = async closing => {
        if (saving) return false;
        if (closing.result !== PR.YES && closing.result !== 1) return true;
        try {
            const values = readCyoaStyleFromDialog(dlg);
            // Legacy themes use the text color as their background. Materialize
            // that tint when the text changes so the background stays put.
            const initialMechColor = cfg.mechColor || CYOA_DEFAULTS.mechColor;
            const initialMechBgColor = cfg.mechBgColor || initialMechColor;
            if (values.mechBgColor === initialMechBgColor && (cfg.mechBgColor || values.mechColor === initialMechColor)) {
                delete values.mechBgColor;
            }
            if (!visualsOnly) {
                Object.assign(values, readConfigFromPopup(dlg), {
                    stripOldChoicesFromPrompt: !!dlg.querySelector('#cyoa-strip-old-prompt')?.checked,
                });
                const prompt = dlg.querySelector('#cyoa-prompt-textarea')?.value.trim() || '';
                values.useCustomPrompt = !!prompt && prompt !== buildCyoaPrompt(values);
                values.customPromptText = values.useCustomPrompt ? prompt : '';
            }
            if (!await saveOperation({ type: 'settings', values })) return true;
            updateCyoaStyle(); return true;
        } catch (error) { if (editor.isCurrent()) toastr.error(error.message, 'CYOA was not saved'); return false; }
    };
    await popup.show();
}


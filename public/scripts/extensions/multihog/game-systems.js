import { buildDefaultWizardSystemPrompt, getEffectiveWizardSystemPrompt, sanitizeSnakeTag, sanitizeUpperTag, buildWizardSystemPrompt, normalizeDrivers, parseWizardResponse } from '../../multihog/game-system-contract.js';
import { generateGameSystemPreview } from '../../multihog/game-system-generation-client.js';
import { getChatViewSignal } from '../../chat-state-client.js';
export { buildDefaultWizardSystemPrompt, getEffectiveWizardSystemPrompt, parseWizardResponse };
// ─────────────────────────────────────────────────────────────────────────
// Game Systems — Wizard, bundle management, and base-section unlocking.
//
// This module owns everything that used to live under the "Sysprompt Editor"
// drawer in index.js: the Custom Sysprompt Library, the AI/Manual section
// builders, and the section editor popup. It additionally implements:
//   1. Game System Wizard   — one AI call generates a linked GM section +
//                              tracker module pair (tag-based, no tool calls).
//   2. Manage Game Systems  — list/toggle/edit/delete/export those bundles.
//   3. Unlock Base Sections — fully override any built-in sysprompt.txt
//                              section while leaving the rest of the prompt
//                              intact.
// ─────────────────────────────────────────────────────────────────────────

import { getSettings, removeChatSetupCatalogEntries, getChatSetupItemScope, setChatSetupItemScope, setChatSetupItemEnabled } from './state-manager.js';
import { escapeHtml } from './memo-processor.js';
import { renderMemoAsCards } from './renderer.js';
import { refreshOrderList } from './ui-editors.js';
import { getSortableDelay } from '../../utils.js';
import { getMainPromptText } from '../../multihog/main-prompt-slot.js';
import { POPUP_RESULT } from '../../popup.js';
import { openManageGameCartridges } from './game-cartridges.js';
import { saveSettingsFields, saveSettingsFieldsDebounced } from './src/state/sqlite-state-store.js';
import {
    refreshRenderedView,
    autoApplySysprompt,
    fetchBaseSyspromptRaw,
} from './src/app/runtime-bridge.js';
import { findActiveUnlockedBaseOverride, isBaseSectionEnabled, isEffectiveSectionEnabled, setLocationMappingEnabled, LOCATION_MAPPING_SECTION_TAG } from './src/state/section-enabled.js';
import { syncMapArchitectOpenerNestedVisibility } from './map-architect-opener.js';
import { normalizeGmContent, unwrapManagedSectionContent } from './src/state/sysprompt-content.js';
import { extractTopLevelSections, isBlankSectionContent, normalizeSectionOrder, transformBaseSectionContent } from '../../multihog/prompt-sections.js';
export { extractTopLevelSections, isBlankSectionContent, normalizeSectionOrder, transformBaseSectionContent };
import {
    bindGameSystemWizardModuleExamplePicker,
    normalizeGameSystemWizardContextPrefs,
    readGameSystemWizardModuleExampleKeysFromUi,
    renderGameSystemWizardModuleExamplePickerHtml,
} from './src/features/game-system-wizard-context.js';
import {
    buildGameSystemWizardPreviewMemo,
    extractGameSystemWizardTemplate,
} from './src/features/game-system-wizard-preview.js';

export { isBaseSectionEnabled, isEffectiveSectionEnabled } from './src/state/section-enabled.js';

const WIZARD_CONTEXT_FIELDS = [
    'gameSystemWizardLookback', 'gameSystemWizardLookbackAll', 'gameSystemWizardInjectLore',
    'gameSystemWizardInjectMemo', 'gameSystemWizardInjectModulePrompts', 'gameSystemWizardModuleExampleKeys',
];
function assertWizardView(signal) {
    if (signal.aborted) throw Object.assign(new Error('This Wizard belongs to a previous chat view. Reopen it.'), { code: 'REVISION_CONFLICT' });
}
const GAME_SYSTEM_BUNDLE_FIELDS = [
    'customSyspromptLibrary', 'customFields', 'gameSystems', 'blockOrder', 'syspromptSectionOrder',
    'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'setup',
];
const CONTROL_ROOM_FIELDS = [
    ...GAME_SYSTEM_BUNDLE_FIELDS, 'syspromptModules', 'npcRelationshipBars', 'customSysprompt',
];

function reportGameSystemSaveError(label, error) {
    console.error(`[Multihog] Could not save ${label}:`, error);
    toastr.error(`${label} was not saved. Reload before editing again.`, 'Multihog');
}

async function persistGameSystemFields(fields, label) {
    try {
        await saveSettingsFields(fields);
        return true;
    } catch (error) {
        reportGameSystemSaveError(label, error);
        return false;
    }
}

function persistGameSystemFieldsDebounced(fields, label, delay = 600) {
    const write = delay > 0
        ? saveSettingsFieldsDebounced(fields, delay)
        : saveSettingsFields(fields);
    void Promise.resolve(write).catch(error => reportGameSystemSaveError(label, error));
}

/** @typedef {{ deferPersistence?: boolean }} SyspromptPersistOptions */

async function persistSyspromptChanges(deferPersistence) {
    if (deferPersistence) return true;
    const saved = await persistGameSystemFields(CONTROL_ROOM_FIELDS, 'System prompt');
    if (!saved) return false;
    await autoApplySysprompt(true);
    return true;
}

function snapshotControlRoomSettings(settings) {
    return {
        syspromptSectionOrder: JSON.parse(JSON.stringify(settings.syspromptSectionOrder || [])),
        syspromptModules: JSON.parse(JSON.stringify(settings.syspromptModules || {})),
        npcRelationshipBars: settings.npcRelationshipBars,
        customSyspromptLibrary: JSON.parse(JSON.stringify(settings.customSyspromptLibrary || [])),
        gameSystems: JSON.parse(JSON.stringify(settings.gameSystems || [])),
        customFields: JSON.parse(JSON.stringify(settings.customFields || [])),
        blockOrder: JSON.parse(JSON.stringify(settings.blockOrder || [])),
        customSysprompt: settings.customSysprompt,
        trackerModuleDatabase: JSON.parse(JSON.stringify(settings.trackerModuleDatabase || [])),
        syspromptSnippetDatabase: JSON.parse(JSON.stringify(settings.syspromptSnippetDatabase || [])),
        gameSystemDatabase: JSON.parse(JSON.stringify(settings.gameSystemDatabase || [])),
    };
}

function restoreControlRoomSettings(settings, snapshot) {
    settings.syspromptSectionOrder = snapshot.syspromptSectionOrder;
    settings.syspromptModules = snapshot.syspromptModules;
    settings.npcRelationshipBars = snapshot.npcRelationshipBars;
    settings.customSyspromptLibrary = snapshot.customSyspromptLibrary;
    settings.gameSystems = snapshot.gameSystems;
    settings.customFields = snapshot.customFields;
    settings.blockOrder = snapshot.blockOrder;
    settings.customSysprompt = snapshot.customSysprompt;
    settings.trackerModuleDatabase = snapshot.trackerModuleDatabase;
    settings.syspromptSnippetDatabase = snapshot.syspromptSnippetDatabase;
    settings.gameSystemDatabase = snapshot.gameSystemDatabase;
}

/** Popup sizing for content-heavy Game Systems dialogs (90% screen, scrollable). */
const GS_POPUP_LARGE = { wide: true, large: true, allowVerticalScrolling: true };
const GS_TEXTAREA_TALL_STYLE = 'width:100%; max-width:100%; box-sizing:border-box; font-size:11px; font-family:monospace; resize:vertical; min-height:280px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;';
const GS_TEXTAREA_EXPORT_STYLE = 'width:100%; max-width:100%; box-sizing:border-box; font-size:11px; font-family:monospace; resize:vertical; min-height:360px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;';
const GS_WIZARD_PROMPT_TEXTAREA_STYLE = 'width:100%; max-width:100%; box-sizing:border-box; font-size:11px; font-family:monospace; resize:vertical; min-height:180px; max-height:min(40vh, 420px); white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;';


/** @param {object} settings @param {string} [overrideText] */

/** @param {object} settings @param {string} text @param {number} [delay] */
function persistWizardSystemPrompt(settings, text, delay = 600) {
    const trimmed = (text || '').trim();
    const defaultPrompt = buildWizardSystemPrompt();
    settings.gameSystemWizardSystemPrompt = (trimmed && trimmed !== defaultPrompt) ? trimmed : '';
    const write = delay > 0
        ? saveSettingsFieldsDebounced(['gameSystemWizardSystemPrompt'], delay)
        : saveSettingsFields(['gameSystemWizardSystemPrompt']);
    return Promise.resolve(write).catch(error => {
        reportGameSystemSaveError('Wizard system prompt', error);
        return false;
    });
}

/** @param {string} textareaId @param {string} promptText */
function buildWizardPromptEditorHtml(textareaId, promptText) {
    return `
        <details style="border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:8px 10px; background:rgba(0,0,0,0.12);">
            <summary style="cursor:pointer; font-size:11px; font-weight:bold; opacity:0.9;">Wizard system prompt <span style="font-weight:normal; opacity:0.65;">(view / edit / copy for Gemini &amp; other bots)</span></summary>
            <div style="font-size:10px; opacity:0.6; line-height:1.35; margin:8px 0 6px;">
                Base architect instructions (no example block). During Generate / Regenerate / Iterate, a Sustenance example matching the current <b>Effect owner</b> choice is appended automatically. Copy this text for external bots — add the example half that matches your effect-owner mode if you want a full reference.
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
                <button type="button" class="menu_button interactable rt-gs-copy-wizard-prompt" data-target="${textareaId}" style="font-size:11px; padding:3px 10px;">
                    <i class="fa-solid fa-copy"></i> Copy prompt
                </button>
                <button type="button" class="menu_button interactable rt-gs-reset-wizard-prompt" data-target="${textareaId}" style="font-size:11px; padding:3px 10px;">
                    <i class="fa-solid fa-rotate-left"></i> Reset to default
                </button>
            </div>
            <textarea id="${textareaId}" class="text_pole" rows="12" style="${GS_WIZARD_PROMPT_TEXTAREA_STYLE}">${escapeHtml(promptText)}</textarea>
        </details>`;
}

/** @param {object} settings @param {string} textareaId */
function bindWizardPromptEditor(settings, textareaId) {
    document.querySelector(`.rt-gs-copy-wizard-prompt[data-target="${textareaId}"]`)?.addEventListener('click', async () => {
        const ta = document.getElementById(textareaId);
        if (!ta) return;
        try {
            await navigator.clipboard.writeText(ta.value);
            toastr['success']('Wizard system prompt copied.', 'Game System Wizard');
        } catch {
            ta.focus();
            ta.select();
            document.execCommand('copy');
            toastr['success']('Wizard system prompt copied.', 'Game System Wizard');
        }
    });
    document.querySelector(`.rt-gs-reset-wizard-prompt[data-target="${textareaId}"]`)?.addEventListener('click', () => {
        const ta = document.getElementById(textareaId);
        if (!ta) return;
        ta.value = buildWizardSystemPrompt();
        persistWizardSystemPrompt(settings, '', 0);
        toastr['info']('Wizard system prompt reset to default.', 'Game System Wizard');
    });
    const ta = document.getElementById(textareaId);
    ta?.addEventListener('change', () => persistWizardSystemPrompt(settings, ta.value, 0));
    ta?.addEventListener('input', () => persistWizardSystemPrompt(settings, ta.value));
}

/** @param {object} settings @param {string} [overrideText] */
function readWizardSystemPromptFromUi(settings, textareaId) {
    const ta = document.getElementById(textareaId);
    const text = ta?.value?.trim() || '';
    persistWizardSystemPrompt(settings, text, 0);
    return getEffectiveWizardSystemPrompt(settings, text);
}

/** Persona / player names that must not be baked into wizard output (use {{user}} instead). */
async function getPlayerMacroReplacementNames() {
    const names = new Set();
    try {
        const script = await import('../../../script.js');
        if (script.name1?.trim()) names.add(script.name1.trim());
    } catch (_) { /* optional */ }
    try {
        const [{ user_avatar }, { power_user }] = await Promise.all([
            import('../../personas.js'),
            import('../../power-user.js'),
        ]);
        const personaName = user_avatar ? (power_user.personas?.[user_avatar] ?? '').trim() : '';
        if (personaName) names.add(personaName);
    } catch (_) { /* optional */ }
    return [...names];
}


// ─────────────────────────────────────────────────────────────────────────
// Small shared helpers
// ─────────────────────────────────────────────────────────────────────────



function uniqueTag(base, isTaken) {
    let candidate = base;
    let counter = 1;
    while (isTaken(candidate)) {
        counter++;
        candidate = `${base}_${counter}`;
    }
    return candidate;
}



// ─────────────────────────────────────────────────────────────────────────
// System Prompt Control Room — ordering + row-resolution helpers.
//
// Every top-level sysprompt section (built-in or custom) is addressed by a
// stable string key: "base:<tag>" for one of the fixed sysprompt.txt tags,
// or "lib:<id>" for a customSyspromptLibrary entry. settings.syspromptSectionOrder
// holds the canonical render order of these keys; index.js's buildSysprompt()
// walks that order and resolves each key via getSectionRowDescriptor() below
// to assemble the final prompt in one deterministic pass.
// ─────────────────────────────────────────────────────────────────────────


/** Narrator Configuration tags whose enabled-state doubles as a base sysprompt toggle. */
const KNOWN_TOGGLE_DEFAULTS = {
    loot: true,
    random_events: true,
    resting: true,
    party_bench: true,
    quests: true,
    CYOA_mode: false,
    dungeon_reality_and_hidden_mapping: true,
};

/** Checkbox ids from the Narrator Configuration panel, keyed by base sysprompt tag. */
const NARRATOR_TOGGLE_IDS = {
    loot: 'rpg_sysprompt_mod_loot',
    random_events: 'rpg_sysprompt_mod_random_events',
    resting: 'rpg_sysprompt_mod_resting',
    party_bench: 'rpg_sysprompt_mod_party_bench',
    quests: 'rpg_sysprompt_mod_quests',
    CYOA_mode: 'rpg_sysprompt_mod_cyoa_mode',
    relationship_tracking: 'rpg_sysprompt_mod_npc_rel_bars',
    dungeon_reality_and_hidden_mapping: 'rpg_sysprompt_mod_dungeon_reality_and_hidden_mapping',
};

const LOCATION_MAPPING_TOGGLE_TITLE = 'Alpha: builds persistent district-scale settlements and room-scale dungeons or significant interiors. Settlement buildings remain assets unless CreateAreaMap explicitly promotes them. Expect sharp edges.';

export function isSectionUnlocked(settings, tag) {
    return !!findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, tag);
}

/** Enables/disables a built-in base section and keeps the Narrator Configuration UI in sync. */
export function setBaseSectionEnabled(tag, enabled, settings) {
    if (tag === 'relationship_tracking') {
        settings.npcRelationshipBars = enabled;
    } else {
        if (!settings.syspromptModules) settings.syspromptModules = {};
        settings.syspromptModules[tag] = enabled;
    }
    syncNarratorToggleUi(tag, settings);
}

/** Pushes current enabled + unlocked/disabled state into a Narrator Configuration checkbox, if one exists for this tag. */
function syncNarratorToggleUi(tag, settings) {
    const id = NARRATOR_TOGGLE_IDS[tag];
    if (!id) return;
    const el = /** @type {HTMLInputElement} */ (document.getElementById(id));
    if (!el) return;
    const unlocked = isSectionUnlocked(settings, tag);
    el.checked = isEffectiveSectionEnabled(tag, settings);
    const label = el.closest('label');
    // Persistent Maps stays a live kill switch even when the sysprompt section is unlocked.
    if (tag === LOCATION_MAPPING_SECTION_TAG) {
        el.disabled = false;
        if (label) label.title = LOCATION_MAPPING_TOGGLE_TITLE;
        syncMapArchitectOpenerNestedVisibility(el.checked);
        return;
    }
    el.disabled = unlocked;
    if (label) label.title = unlocked ? 'Managed in Game Systems (unlocked) — edit it there instead.' : '';
}

/**
 * Syncs every Narrator Configuration checkbox against current settings — disabling
 * ones whose section is unlocked, and reflecting current enabled state for the rest.
 * Call once on settings init, and after any Control Room enable/unlock/re-lock change.
 */
export function syncAllNarratorTogglesForUnlockState() {
    const settings = getSettings();
    Object.keys(NARRATOR_TOGGLE_IDS).forEach(tag => syncNarratorToggleUi(tag, settings));
}


/**
 * Resolves one order key into a display/action descriptor used by both the
 * Control Room UI and buildSysprompt()'s final assembly.
 * @param {string} key - "base:<tag>" or "lib:<id>"
 * @param {object} settings
 * @param {Map<string,string>} baseSectionMap - tag -> raw inner content, from extractTopLevelSections()
 * @returns {null|{key:string, kind:'base'|'unlocked'|'custom'|'wizard', tag:string, libId:(string|null), gameSystemId:(string|null), label:string, description:string, enabled:boolean, content:string}}
 */
export function getSectionRowDescriptor(key, settings, baseSectionMap) {
    const library = settings.customSyspromptLibrary || [];
    if (key.startsWith('base:')) {
        const tag = key.slice(5);
        const override = findActiveUnlockedBaseOverride(library, tag);
        if (override) {
            return {
                key, kind: 'unlocked', tag,
                libId: override.id,
                gameSystemId: null,
                label: `<${tag}>`,
                description: override.description || `Unlocked override of <${tag}>`,
                enabled: !!override.enabled,
                content: override.content,
                scope: getChatSetupItemScope(settings, 'syspromptSnippet', override),
                scopeInherited: false,
            };
        }
        return {
            key, kind: 'base', tag,
            libId: null,
            gameSystemId: null,
            label: `<${tag}>`,
            description: '',
            enabled: isBaseSectionEnabled(tag, settings),
            content: baseSectionMap.get(tag) ?? '',
        };
    }

    const id = key.slice(4);
    const item = library.find(p => p.id === id);
    if (!item) return null;
    if (item.origin === 'wizard') {
        const gs = (settings.gameSystems || []).find(g => g.syspromptLibraryId === id);
        const wizardSubtext = buildWizardControlRoomSubtext(gs, settings);
        return {
            key, kind: 'wizard', tag: item.tag,
            libId: item.id,
            gameSystemId: gs?.id || null,
            icon: item.icon,
            label: `<${item.tag}>`,
            description: wizardSubtext || item.description || '',
            enabled: !!item.enabled,
            content: item.content,
            scope: getChatSetupItemScope(settings, 'syspromptSnippet', item),
            scopeInherited: true,
            scopeOwnerName: gs?.name || 'Game System',
        };
    }
    return {
        key, kind: 'custom', tag: item.tag,
        libId: item.id,
        gameSystemId: null,
        icon: item.icon,
        label: `<${item.tag}>`,
        description: item.description || 'Custom Section',
        enabled: !!item.enabled,
        content: item.content,
        scope: getChatSetupItemScope(settings, 'syspromptSnippet', item),
        scopeInherited: false,
    };
}

// ─────────────────────────────────────────────────────────────────────────
// Unified Section Editor (moved from index.js, used by the Advanced tools
// and by Unlock Base Sections)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Show a unified popup for creating or editing a custom sysprompt section.
 * @param {object} opts
 * @param {'ai'|'manual'|'edit'} opts.mode
 * @param {string} [opts.tag]          - Pre-filled tag name (without angle brackets)
 * @param {string} [opts.description]  - Pre-filled label/description text
 * @param {string} [opts.content]      - Pre-filled XML content
 * @param {function} [opts.onRegenerate] - Async fn(desc) -> string; present in 'ai' mode
 * @returns {Promise<{tag:string, description:string, content:string, saveMode:string}|null>}
 */
export async function showSectionEditor({ mode = 'manual', tag = '', description = '', content = '', onRegenerate = null } = {}) {
    const { Popup } = SillyTavern.getContext();
    const editorContent = mode === 'edit' && tag
        ? unwrapManagedSectionContent(tag, content)
        : content;

    const titleMap = {
        ai: '✨ Review Generated Section',
        manual: '📝 Add Section Manually',
        edit: '✏️ Edit Section',
    };

    const showSaveOptions = mode !== 'edit';
    const showRegenerate = mode === 'ai';

    const editorHtml = `
        <div id="rt-section-editor" style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box;">
            <div style="display:flex; gap:8px;">
                <div style="flex:1;">
                    <div style="font-size:11px; opacity:0.7; margin-bottom:4px;">Tag Name (snake_case)</div>
                    <input id="rt-se-tag" type="text" class="text_pole" value="${escapeHtml(tag)}"
                        placeholder="e.g. reputation_system"
                        style="width:100%; font-size:12px; font-family:monospace;">
                </div>
                <div style="flex:2;">
                    <div style="font-size:11px; opacity:0.7; margin-bottom:4px;">Label / Description</div>
                    <input id="rt-se-desc" type="text" class="text_pole" value="${escapeHtml(description)}"
                        placeholder="Brief description of this section"
                        style="width:100%; font-size:12px;">
                </div>
            </div>
            <div>
                <div style="font-size:11px; opacity:0.7; margin-bottom:4px;">XML Content — paste or edit freely (outer XML tag is managed automatically)</div>
                <textarea id="rt-se-content" class="text_pole" rows="18"
                    style="width:100%; max-width:100%; box-sizing:border-box; font-size:11px; font-family:monospace; resize:vertical; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; min-height:280px;"
                    placeholder="  Rules go here...\n  - Rule 1\n  - Rule 2"
                    >${escapeHtml(editorContent)}</textarea>
            </div>
            ${showRegenerate ? `<button id="rt-se-regen" class="menu_button interactable" style="background:rgba(180,100,255,0.15); border-color:rgba(180,100,255,0.4); width:100%;"><i class="fa-solid fa-rotate"></i> Regenerate with AI</button>` : ''}
            ${showSaveOptions ? `
            <div style="padding:10px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.2);">
                <div style="font-size:11px; font-weight:bold; margin-bottom:6px;">Save Options:</div>
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer; margin-bottom:4px;">
                    <input type="radio" name="rt_se_save_mode" id="rt-se-mode-apply" value="apply" checked style="margin:0;">
                    <span style="font-size:12px;">Save to Library &amp; Apply to Sysprompt</span>
                </label>
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                    <input type="radio" name="rt_se_save_mode" id="rt-se-mode-library" value="library" style="margin:0;">
                    <span style="font-size:12px;">Save to Library Only</span>
                </label>
            </div>` : ''}
        </div>
    `;

    let currentTag = tag;
    let currentDesc = description;
    let currentContent = editorContent;
    let currentSaveMode = 'apply';

    // Attach event listeners after DOM is ready
    setTimeout(() => {
        const tagEl = document.getElementById('rt-se-tag');
        const descEl = document.getElementById('rt-se-desc');
        const contentEl = document.getElementById('rt-se-content');

        if (tagEl) {
            tagEl.addEventListener('input', () => { currentTag = tagEl.value; });
        }
        if (descEl) {
            descEl.addEventListener('input', () => { currentDesc = descEl.value; });
        }
        if (contentEl) {
            contentEl.addEventListener('input', () => { currentContent = contentEl.value; });
        }

        // Handle save mode radio buttons
        const saveModeEls = document.querySelectorAll('input[name="rt_se_save_mode"]');
        saveModeEls.forEach(el => {
            el.addEventListener('change', () => {
                const checked = document.querySelector('input[name="rt_se_save_mode"]:checked');
                if (checked) currentSaveMode = checked.value;
            });
        });

        // Attach regen handler
        if (showRegenerate && onRegenerate) {
            const regenBtn = document.getElementById('rt-se-regen');
            if (regenBtn) {
                regenBtn.addEventListener('click', async () => {
                    const currentDescVal = descEl ? descEl.value.trim() : description;
                    regenBtn.disabled = true;
                    regenBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Regenerating...';
                    try {
                        const newContent = await onRegenerate(currentDescVal);
                        const extractedTag = newContent.match(/^<(\w+[\w_-]*)/)?.[1];
                        const managedTag = extractedTag || tagEl?.value.trim() || currentTag;
                        const editableContent = managedTag
                            ? unwrapManagedSectionContent(managedTag, newContent)
                            : newContent;
                        if (contentEl) {
                            contentEl.value = editableContent;
                            currentContent = editableContent;
                        }
                        if (extractedTag && tagEl) {
                            if (!tagEl.value.trim()) {
                                tagEl.value = extractedTag;
                                currentTag = extractedTag;
                            }
                        }
                        toastr['success']('Section regenerated!', 'AI Section Builder');
                    } catch (err) {
                        toastr['error'](`Regeneration failed: ${err.message}`, 'AI Section Builder');
                    } finally {
                        regenBtn.disabled = false;
                        regenBtn.innerHTML = '<i class="fa-solid fa-rotate"></i> Regenerate with AI';
                    }
                });
            }
        }
    }, 100);

    const confirmed = await Popup.show.confirm(
        titleMap[mode] || '📝 Section Editor',
        editorHtml,
        { okButton: mode === 'edit' ? 'Save Changes' : 'Save Section', cancelButton: 'Cancel', ...GS_POPUP_LARGE }
    );
    if (!confirmed) return null;

    let finalContent = currentContent.trim();
    if (!finalContent) {
        toastr['warning']('Section content cannot be empty.', 'Section Builder');
        return null;
    }
    let finalTag = currentTag.trim().replace(/[^\w_-]/g, '');

    // Accept pasted full XML, but always reduce application-managed wrappers to
    // one pair. This also repairs sections affected by the old repeated-wrap bug.
    const pastedTag = finalContent.match(/^<(\w+[\w_-]*)(?:\s+[^>]*)*>/)?.[1];
    if (!finalTag) finalTag = pastedTag || 'custom_section';
    if (pastedTag && pastedTag.toLowerCase() !== finalTag.toLowerCase()) {
        finalContent = unwrapManagedSectionContent(pastedTag, finalContent);
    }
    finalContent = normalizeGmContent(finalTag, finalContent);

    return {
        tag: finalTag,
        description: currentDesc.trim(),
        content: finalContent,
        saveMode: currentSaveMode,
    };
}

// ─────────────────────────────────────────────────────────────────────────
// Advanced tools (moved from index.js): AI/Manual single-section builders,
// used by the System Prompt Control Room toolbar. Their raw library-list
// popup was absorbed into the Control Room itself.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Removes all plain AI/manually-added custom sections (leaving Game System
 * Wizard bundles and Unlocked Base Sections untouched) and resets the
 * section order so it re-seeds from scratch on next build.
 */
export async function resetSyspromptLibrary(options = {}) {
    const { deferPersistence = false } = options;
    if (!confirm('This will remove all AI-generated / manually-added custom sections (Game Systems and Unlocked Sections are left untouched) and restore the default section order. Proceed?')) return;
    const settings = getSettings();
    const removedIds = (settings.customSyspromptLibrary || [])
        .filter(p => p.origin !== 'unlocked_base' && p.origin !== 'wizard')
        .map(p => p.id);
    settings.customSyspromptLibrary = (settings.customSyspromptLibrary || []).filter(p => p.origin === 'unlocked_base' || p.origin === 'wizard');
    removeChatSetupCatalogEntries(settings, { syspromptIds: removedIds });
    settings.syspromptSectionOrder = [];
    const saved = await persistSyspromptChanges(deferPersistence);
    if (saved && !deferPersistence) {
        toastr['success']('Custom sections cleared & section order reset to defaults! 🔄', 'System Prompt Control Room');
    }
}

export async function runAiSectionBuilder(options = {}) {
    const wizardViewSignal = getChatViewSignal();
    const { deferPersistence = false } = options;
    const settings = getSettings();

    const generateSection = async (description) => {
        assertWizardView(wizardViewSignal);
        const result = await generateGameSystemPreview({ kind: 'game-system', mode: 'section-create', description });
        assertWizardView(wizardViewSignal);
        return result.section;
    };

    // Step 1: get description
    const { Popup } = SillyTavern.getContext();
    const inputContent = `
        <div style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box;">
            <div style="font-size:13px; opacity:0.9; font-weight:bold;">✨ AI Section Builder</div>
            <div style="font-size:11px; opacity:0.7; line-height:1.4;">
                Describe a new system, mechanic, or rule you want added to your D&amp;D system prompt. The AI will generate a properly formatted XML section ready to be appended.
            </div>
            <textarea id="rt_ai_section_desc" rows="4" class="text_pole"
                style="font-size:12px; resize:vertical; width:100%;"
                placeholder="Example: A reputation system where NPCs in different factions track the player's standing."></textarea>
        </div>
    `;

    let description = '';
    setTimeout(() => {
        const ta = document.getElementById('rt_ai_section_desc');
        if (ta) ta.addEventListener('input', () => { description = ta.value.trim(); });
    }, 100);

    const inputResult = await Popup.show.confirm('✨ AI Section Builder', inputContent, { okButton: 'Generate', cancelButton: 'Cancel', wide: true, large: true });
    if (!inputResult) return;

    if (!description) {
        toastr['warning']('Please describe the mechanic/system you want.', 'AI Section Builder');
        return;
    }

    // Step 2: generate
    toastr['info']('Generating section with AI...', 'AI Section Builder', { timeOut: 3000 });
    try {
        const section = await generateSection(description);
        const extractedTag = section.match(/^<(\w+[\w_-]*)/)?.[1] || '';

        // Step 3: show unified editor (ai mode)
        const result = await showSectionEditor({
            mode: 'ai',
            tag: extractedTag,
            description,
            content: section,
            onRegenerate: generateSection,
        });
        if (!result) {
            toastr['info']('Section builder cancelled.', 'AI Section Builder');
            return;
        }

        const newItem = {
            id: Date.now().toString(),
            tag: result.tag,
            content: result.content,
            enabled: result.saveMode === 'apply',
            scope: 'chat',
            icon: 'fa-wand-magic-sparkles',
            description: result.description || description,
        };

        assertWizardView(wizardViewSignal);
        settings.customSyspromptLibrary = settings.customSyspromptLibrary || [];
        settings.customSyspromptLibrary.push(newItem);
        const saved = await persistSyspromptChanges(deferPersistence);

        if (saved && !deferPersistence) {
            if (result.saveMode === 'apply') {
                toastr['success']('Saved to Library & Applied to Sysprompt! \u2705', 'AI Section Builder');
            } else {
                toastr['success']('Saved to Library! \u2705', 'AI Section Builder');
            }
        }
    } catch (err) {
        console.error('[RPG Tracker] AI Section Builder error:', err);
        toastr['error'](`Failed to generate section: ${err.message}`, 'AI Section Builder');
    }
}

export async function runManualSectionBuilder(options = {}) {
    const { deferPersistence = false } = options;
    const settings = getSettings();
    const result = await showSectionEditor({ mode: 'manual' });
    if (!result) return;

    const newItem = {
        id: Date.now().toString(),
        tag: result.tag,
        content: result.content,
        enabled: result.saveMode === 'apply',
        scope: 'chat',
        icon: 'fa-pen-to-square',
        description: result.description || 'Custom Section',
    };

    settings.customSyspromptLibrary = settings.customSyspromptLibrary || [];
    settings.customSyspromptLibrary.push(newItem);
    const saved = await persistSyspromptChanges(deferPersistence);

    if (saved && !deferPersistence) {
        if (result.saveMode === 'apply') {
            toastr['success']('Saved to Library & Applied to Sysprompt! \u2705', 'Section Builder');
        } else {
            toastr['success']('Saved to Library! \u2705', 'Section Builder');
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Game System Wizard — single AI call, tag-based schema (no JSON, no tool calls)
// ─────────────────────────────────────────────────────────────────────────









/** One combined AI call that drafts both halves of a new game system. */
async function generateGameSystemDraft(settings, description, systemPrompt, effectOwner = 'tracker') {
    return generateGameSystemPreview({ kind: 'game-system', mode: 'draft', description, systemPrompt, effectOwner });
}






/** Focused regeneration of just the GM half, keeping the tracker half's current text as context. */
async function regenerateGmSection(settings, description, gmTag, drivers, trackerTag = '', effectOwner = 'tracker', systemPrompt) {
    const result = await generateGameSystemPreview({ kind: 'game-system', mode: 'gm', description, gmTag, drivers, ...(trackerTag ? { trackerTag } : {}), effectOwner, systemPrompt });
    return result.gmContent;
}

/** Focused regeneration of just the tracker half. */
async function regenerateTrackerModule(settings, description, trackerTag, drivers, effectOwner = 'tracker', systemPrompt) {
    return generateGameSystemPreview({ kind: 'game-system', mode: 'tracker', description, trackerTag, drivers, effectOwner, systemPrompt });
}

/**
 * Regenerates BOTH halves together in a single AI call so they stay fully
 * coherent (matching effect-owner treatment, consistent recovery split) — this is the
 * recommended path whenever drivers or effect_owner have just been changed,
 * since regenerating only one half independently can leave the pair in a
 * mismatched state (e.g. one half still written for the old effect owner).
 */
async function regenerateBothHalves(settings, description, gmTag, trackerTag, drivers, effectOwner = 'tracker', systemPrompt) {
    return generateGameSystemPreview({ kind: 'game-system', mode: 'both', description, gmTag, trackerTag, drivers, effectOwner, systemPrompt });
}

/**
 * Revises the current draft in place using user iteration feedback. Keeps tags
 * and driver/effect-owner settings from the preview UI; only rewrites content.
 */
async function iterateGameSystemDraft(settings, options) {
    return generateGameSystemPreview({ ...options, kind: 'game-system', mode: 'iterate' });
}

/** @returns {Promise<string|null>} User's iteration feedback, or null if cancelled. */
async function promptGameSystemIterationFeedback() {
    const { Popup } = SillyTavern.getContext();
    let feedback = '';

    const inputHtml = `
        <div style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box; text-align:left;">
            <div style="font-size:11px; opacity:0.75; line-height:1.4;">
                Describe what to change, add, or fix. The AI will revise the current draft in place — tags, drivers, and effect owner stay as configured on the review screen.
            </div>
            <textarea id="rt_gs_iterate_feedback" rows="5" class="text_pole"
                style="font-size:12px; resize:vertical; width:100%;"
                placeholder="Example: Remove the GM delta annotations — thirst should only tick from [TIME], not from narrative judgment. Make the GM section a short blurb plus item restore values only."></textarea>
        </div>
    `;

    setTimeout(() => {
        const ta = document.getElementById('rt_gs_iterate_feedback');
        if (ta) {
            const sync = () => { feedback = ta.value.trim(); };
            sync();
            ta.addEventListener('input', sync);
            ta.addEventListener('change', sync);
            ta.focus();
        }
    }, 100);

    const inputResult = await Popup.show.confirm('✨ Iterate with AI', inputHtml, { okButton: 'Apply Changes', cancelButton: 'Cancel' });
    if (!inputResult) return null;
    if (!feedback) {
        const ta = document.getElementById('rt_gs_iterate_feedback');
        feedback = ta?.value?.trim() || '';
    }
    if (!feedback) {
        toastr['warning']('Please describe what you want changed.', 'Game System Wizard');
        return null;
    }
    return feedback;
}

/**
 * Preview/edit popup for a wizard draft. Lets the user tweak name/icon,
 * toggle whether a tracker module is included, choose who owns threshold
 * effects, edit both content blocks, regenerate either half with AI, or
 * iterate on the full draft with natural-language feedback.
 * @returns {Promise<object|null>}
 */
async function showGameSystemPreview(parsed, { description = '', isEdit = false, allowBack = false } = {}) {
    const wizardViewSignal = getChatViewSignal();
    const { Popup } = SillyTavern.getContext();
    const settings = getSettings();
    const previewContextPrefs = normalizeGameSystemWizardContextPrefs(settings);

    let state = {
        name: parsed.name,
        icon: parsed.icon,
        includeGm: parsed.includeGm !== false,
        includeTracker: !!parsed.needsTracker,
        driverTime: !!parsed.driverTime,
        driverGmAnnotation: !!parsed.driverGmAnnotation,
        driverStatedFact: !!parsed.driverStatedFact,
        effectOwner: parsed.effectOwner || 'tracker',
        gmTag: parsed.gmTag,
        gmContent: parsed.gmContent,
        trackerTag: parsed.trackerTag,
        trackerLabel: parsed.trackerLabel,
        trackerIcon: parsed.trackerIcon,
        trackerContent: parsed.trackerContent,
    };

    const html = `
        <div id="rt-gs-preview" style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box; text-align:left;">
            <div style="display:flex; gap:8px;">
                <input id="rt-gs-icon" type="text" class="text_pole" value="${escapeHtml(state.icon)}" style="width:44px; text-align:center;" title="Icon (emoji)">
                <input id="rt-gs-name" type="text" class="text_pole" value="${escapeHtml(state.name)}" style="flex:1;" placeholder="System name">
            </div>

            <label class="checkbox_label" style="font-size:12px;">
                <input type="checkbox" id="rt-gs-include-tracker" ${state.includeTracker ? 'checked' : ''}>
                <span>Needs a tracker module (persistent state tracked every turn)</span>
            </label>

            <div id="rt-gs-driver-row" style="display:${state.includeTracker ? 'flex' : 'none'}; flex-direction:column; gap:8px; padding:8px 10px; background:rgba(0,0,0,0.2); border-radius:6px; border:1px solid rgba(255,255,255,0.08);">
                <div style="font-size:11px; font-weight:bold; opacity:0.8;">How does the value change? (pick one or more)</div>
                <label style="display:flex; align-items:flex-start; gap:8px; font-size:12px; cursor:pointer;">
                    <input type="checkbox" id="rt-gs-driver-time" ${state.driverTime ? 'checked' : ''} style="margin-top:2px;">
                    <span><b>Auto-ticks over time</b> — drifts automatically each turn based on elapsed [TIME] minutes. Use for hunger, thirst, fatigue, torch fuel.</span>
                </label>
                <label style="display:flex; align-items:flex-start; gap:8px; font-size:12px; cursor:pointer;">
                    <input type="checkbox" id="rt-gs-driver-gm" ${state.driverGmAnnotation ? 'checked' : ''} style="margin-top:2px;">
                    <span><b>GM declares deltas</b> — needs narrative judgment only the full-context Narrator can make. Use for faction reputation, trust, sanity.</span>
                </label>
                <label style="display:flex; align-items:flex-start; gap:8px; font-size:12px; cursor:pointer;">
                    <input type="checkbox" id="rt-gs-driver-fact" ${state.driverStatedFact ? 'checked' : ''} style="margin-top:2px;">
                    <span><b>Tracker reads a stated fact</b> — the exact number is already plain in the narration each turn (e.g. a stated damage amount).</span>
                </label>
                <div style="font-size:10px; opacity:0.55; line-height:1.3;">Most mechanics need exactly one. Combine only when genuinely mixed (e.g. radiation ticking from exposure time, plus an occasional GM-judged narrative jolt).</div>
            </div>

            <div id="rt-gs-effect-owner-row" style="display:${state.includeTracker ? 'flex' : 'none'}; flex-direction:column; gap:8px; padding:8px 10px; background:rgba(0,0,0,0.2); border-radius:6px; border:1px solid rgba(255,255,255,0.08);">
                <div style="display:flex; align-items:center; gap:14px;">
                    <span style="font-size:11px; font-weight:bold; opacity:0.8; width:110px;">Effect owner:</span>
                    <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer;">
                        <input type="radio" name="rt_gs_effect_owner" value="tracker" ${state.effectOwner === 'tracker' ? 'checked' : ''}> Tracker (effects in state memo)
                    </label>
                    <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer;">
                        <input type="radio" name="rt_gs_effect_owner" value="gm" ${state.effectOwner === 'gm' ? 'checked' : ''}> GM section (effects in main sysprompt)
                    </label>
                </div>
                <div style="font-size:10px; opacity:0.55; line-height:1.3;">Changing effect owner rewrites which half owns threshold consequences. Use <b>Regenerate Both</b> after switching — the appended Sustenance example updates to match.</div>
            </div>

            <div id="rt-gs-regen-both-row" style="display:${state.includeTracker ? 'flex' : 'none'}; align-items:center; justify-content:space-between; gap:10px; padding:8px 10px; background:rgba(255,180,60,0.08); border:1px solid rgba(255,180,60,0.3); border-radius:6px;">
                <span style="font-size:11px; opacity:0.8; line-height:1.3;">Changed a driver or the effect owner above? Regenerate both halves together so they don't fall out of sync.</span>
                <button id="rt-gs-regen-both" class="menu_button interactable" style="font-size:11px; padding:4px 10px; white-space:nowrap; background:rgba(255,180,60,0.18); border-color:rgba(255,180,60,0.5);" title="Regenerate both the GM section and tracker module together, using the current drivers/effect owner">
                    <i class="fa-solid fa-arrows-rotate"></i> Regenerate Both
                </button>
            </div>

            <div id="rt-gs-iterate-row" style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 10px; background:rgba(180,100,255,0.08); border:1px solid rgba(180,100,255,0.3); border-radius:6px;">
                <span style="font-size:11px; opacity:0.8; line-height:1.3;">Want specific changes? Tell the AI what to fix — it revises the current draft in place.</span>
                <button id="rt-gs-iterate" class="menu_button interactable" style="font-size:11px; padding:4px 10px; white-space:nowrap; background:rgba(180,100,255,0.18); border-color:rgba(180,100,255,0.5);" title="Describe changes and let AI revise the current GM section and tracker module">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> Iterate with AI
                </button>
            </div>

            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 10px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.12);">
                <span style="font-size:11px; font-weight:bold; opacity:0.85;">AI context for Regenerate / Iterate</span>
                <span style="font-size:10px; opacity:0.6;">Last</span>
                <input id="rt_gs_preview_lookback" type="number" min="0" max="200" step="1" value="${previewContextPrefs.lookback}" class="text_pole" style="width:72px; font-size:11px;">
                <span style="font-size:10px; opacity:0.6;">chat messages</span>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_preview_lookback_all" type="checkbox" ${previewContextPrefs.lookbackAll ? 'checked' : ''}>
                    <span>Entire chat</span>
                </label>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_preview_inject_lore" type="checkbox" ${previewContextPrefs.injectLore ? 'checked' : ''}>
                    <span>Lorebook Agent lore</span>
                </label>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_preview_inject_memo" type="checkbox" ${previewContextPrefs.injectMemo ? 'checked' : ''}>
                    <span>State Tracker memo</span>
                </label>
            </div>

            ${renderGameSystemWizardModuleExamplePickerHtml(settings, {
                idPrefix: 'rt_gs_preview',
                injectEnabled: previewContextPrefs.injectModulePrompts,
                selectedKeys: previewContextPrefs.moduleExampleKeys,
            })}

            ${buildWizardPromptEditorHtml('rt-gs-wizard-system-prompt', getEffectiveWizardSystemPrompt(settings))}

            <div style="border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:10px; background:rgba(0,0,0,0.15);">
                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
                    <b style="font-size:12px;">GM Sysprompt Section &lt;<span id="rt-gs-gmtag-label">${escapeHtml(state.gmTag)}</span>&gt;</b>
                    <button id="rt-gs-regen-gm" class="menu_button interactable" style="font-size:11px; padding:2px 8px; background:rgba(180,100,255,0.15); border-color:rgba(180,100,255,0.4);" title="Regenerate this half with AI"><i class="fa-solid fa-rotate"></i> Regenerate</button>
                </div>
                <input id="rt-gs-gmtag" type="text" class="text_pole" value="${escapeHtml(state.gmTag)}" style="width:100%; font-size:11px; font-family:monospace; margin-bottom:6px;" placeholder="snake_case_tag">
                <textarea id="rt-gs-gmcontent" class="text_pole" rows="18" style="${GS_TEXTAREA_TALL_STYLE}">${escapeHtml(state.gmContent)}</textarea>
            </div>

            <div id="rt-gs-tracker-block" style="display:${state.includeTracker ? 'block' : 'none'}; border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:10px; background:rgba(0,0,0,0.15);">
                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
                    <b style="font-size:12px;">Tracker Module [<span id="rt-gs-trktag-label">${escapeHtml(state.trackerTag)}</span>]</b>
                    <button id="rt-gs-regen-tracker" class="menu_button interactable" style="font-size:11px; padding:2px 8px; background:rgba(180,100,255,0.15); border-color:rgba(180,100,255,0.4);" title="Regenerate this half with AI"><i class="fa-solid fa-rotate"></i> Regenerate</button>
                </div>
                <div style="display:flex; gap:6px; margin-bottom:6px;">
                    <input id="rt-gs-trkicon" type="text" class="text_pole" value="${escapeHtml(state.trackerIcon)}" style="width:44px; text-align:center;" title="Icon (emoji)">
                    <input id="rt-gs-trktag" type="text" class="text_pole" value="${escapeHtml(state.trackerTag)}" style="width:140px; font-family:monospace;" placeholder="TAG">
                    <input id="rt-gs-trklabel" type="text" class="text_pole" value="${escapeHtml(state.trackerLabel)}" style="flex:1;" placeholder="Display label">
                </div>
                <textarea id="rt-gs-trkcontent" class="text_pole" rows="18" style="${GS_TEXTAREA_TALL_STYLE}">${escapeHtml(state.trackerContent)}</textarea>
                <div style="margin-top:10px; font-size:11px; font-weight:bold;">UI Live Preview</div>
                <div style="font-size:10px; opacity:0.58; line-height:1.35; margin:3px 0 6px;">Automatically renders the last complete [${escapeHtml(state.trackerTag)}] sample block found above. Edit that source block to update this read-only preview.</div>
                <div id="rt-gs-ui-live-preview" class="rpg-tracker-render-view" style="min-height:58px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.2); padding:4px; overflow:hidden;"></div>
            </div>

            <div style="padding:10px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.2);">
                <div style="font-size:11px; font-weight:bold; margin-bottom:6px;">Save Options:</div>
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer; margin-bottom:4px;">
                    <input type="radio" name="rt_gs_save_mode" id="rt-gs-mode-apply" value="apply" checked style="margin:0;">
                    <span style="font-size:12px;">Enable &amp; Apply Now</span>
                </label>
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                    <input type="radio" name="rt_gs_save_mode" id="rt-gs-mode-disabled" value="disabled" style="margin:0;">
                    <span style="font-size:12px;">Save Disabled (enable later)</span>
                </label>
            </div>
        </div>
    `;

    setTimeout(() => {
        const $id = (id) => document.getElementById(id);
        bindWizardPromptEditor(settings, 'rt-gs-wizard-system-prompt');
        const getWizardSystemPrompt = () => readWizardSystemPromptFromUi(settings, 'rt-gs-wizard-system-prompt');
        const previewLookback = $id('rt_gs_preview_lookback');
        const previewLookbackAll = $id('rt_gs_preview_lookback_all');
        const previewLore = $id('rt_gs_preview_inject_lore');
        const previewMemo = $id('rt_gs_preview_inject_memo');
        const previewRoot = $id('rt-gs-preview');
        bindGameSystemWizardModuleExamplePicker(previewRoot, 'rt_gs_preview');
        const syncPreviewContextPrefs = () => {
            const prefs = normalizeGameSystemWizardContextPrefs({
                gameSystemWizardLookback: previewLookback?.value,
                gameSystemWizardLookbackAll: !!previewLookbackAll?.checked,
                gameSystemWizardInjectLore: !!previewLore?.checked,
                gameSystemWizardInjectMemo: !!previewMemo?.checked,
                gameSystemWizardInjectModulePrompts: !!previewRoot?.querySelector('#rt_gs_preview_inject_modules')?.checked,
                gameSystemWizardModuleExampleKeys: readGameSystemWizardModuleExampleKeysFromUi(previewRoot),
            });
            settings.gameSystemWizardLookback = prefs.lookback;
            settings.gameSystemWizardLookbackAll = prefs.lookbackAll;
            settings.gameSystemWizardInjectLore = prefs.injectLore;
            settings.gameSystemWizardInjectMemo = prefs.injectMemo;
            settings.gameSystemWizardInjectModulePrompts = prefs.injectModulePrompts;
            settings.gameSystemWizardModuleExampleKeys = prefs.moduleExampleKeys;
            if (previewLookback) {
                previewLookback.value = String(prefs.lookback);
                previewLookback.disabled = prefs.lookbackAll;
            }
            persistGameSystemFieldsDebounced(WIZARD_CONTEXT_FIELDS, 'Wizard context');
        };
        previewLookback?.addEventListener('input', syncPreviewContextPrefs);
        previewLookback?.addEventListener('change', syncPreviewContextPrefs);
        previewLookback?.addEventListener('blur', syncPreviewContextPrefs);
        previewLookbackAll?.addEventListener('change', syncPreviewContextPrefs);
        previewLore?.addEventListener('change', syncPreviewContextPrefs);
        previewMemo?.addEventListener('change', syncPreviewContextPrefs);
        previewRoot?.querySelector('#rt_gs_preview_inject_modules')?.addEventListener('change', syncPreviewContextPrefs);
        previewRoot?.querySelectorAll('input[data-module-example-key]').forEach(box => {
            box.addEventListener('change', syncPreviewContextPrefs);
        });
        if (previewLookback) previewLookback.disabled = previewContextPrefs.lookbackAll;
        const previewSectionPages = {};
        let previewFullView = false;
        let previousPreviewTag = '';
        const renderUiLivePreview = (force = false) => {
            const preview = $id('rt-gs-ui-live-preview');
            if (!preview) return;
            const trackerTag = sanitizeUpperTag($id('rt-gs-trktag')?.value || state.trackerTag);
            if (trackerTag !== previousPreviewTag) {
                previewFullView = false;
                for (const key of Object.keys(previewSectionPages)) delete previewSectionPages[key];
                previousPreviewTag = trackerTag;
            }
            const trackerContent = $id('rt-gs-trkcontent')?.value ?? state.trackerContent;
            const previewMemo = buildGameSystemWizardPreviewMemo(trackerContent, trackerTag);
            if (!previewMemo) {
                preview.innerHTML = `<div class="rt-empty" style="min-height:42px; padding:10px; font-size:11px;">Add a complete [${escapeHtml(trackerTag || 'TRACKER_TAG')}] ... [/${escapeHtml(trackerTag || 'TRACKER_TAG')}] example block above to see its UI preview.</div>`;
                return;
            }

            const appSettings = getSettings();
            const savedCustomFields = appSettings.customFields || [];
            const ghostField = {
                tag: trackerTag,
                label: $id('rt-gs-trklabel')?.value || state.trackerLabel || trackerTag,
                icon: $id('rt-gs-trkicon')?.value || state.trackerIcon || '📄',
                prompt: '',
                template: extractGameSystemWizardTemplate(trackerContent, trackerTag),
                enabled: true,
            };
            appSettings.customFields = [
                ...savedCustomFields.filter(field => String(field?.tag || '').toUpperCase() !== trackerTag),
                ghostField,
            ];
            settings.customFields = appSettings.customFields;
            try {
                preview.innerHTML = renderMemoAsCards(previewMemo, trackerTag, previewSectionPages, {
                    fullViewSections: previewFullView ? [trackerTag] : [],
                    showCategorySettings: false,
                });
            } finally {
                appSettings.customFields = savedCustomFields;
                settings.customFields = savedCustomFields;
            }

            preview.querySelector('.rt-fullview-btn')?.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                previewFullView = !previewFullView;
                previewSectionPages[trackerTag] = 0;
                renderUiLivePreview(true);
            });
            preview.querySelectorAll('.rt-page-btn').forEach(button => {
                button.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopPropagation();
                    const direction = Number(button.dataset.dir) || 0;
                    previewSectionPages[trackerTag] = Math.max(0, (previewSectionPages[trackerTag] || 0) + direction);
                    renderUiLivePreview(true);
                });
            });
        };
        $id('rt-gs-icon')?.addEventListener('input', e => { state.icon = e.target.value; });
        $id('rt-gs-name')?.addEventListener('input', e => { state.name = e.target.value; });
        $id('rt-gs-gmtag')?.addEventListener('input', e => { state.gmTag = e.target.value; const lbl = $id('rt-gs-gmtag-label'); if (lbl) lbl.textContent = e.target.value; });
        $id('rt-gs-gmcontent')?.addEventListener('input', e => { state.gmContent = e.target.value; });
        $id('rt-gs-trktag')?.addEventListener('input', e => { state.trackerTag = e.target.value; const lbl = $id('rt-gs-trktag-label'); if (lbl) lbl.textContent = e.target.value; renderUiLivePreview(); });
        $id('rt-gs-trklabel')?.addEventListener('input', e => { state.trackerLabel = e.target.value; renderUiLivePreview(); });
        $id('rt-gs-trkicon')?.addEventListener('input', e => { state.trackerIcon = e.target.value; renderUiLivePreview(); });
        $id('rt-gs-trkcontent')?.addEventListener('input', e => { state.trackerContent = e.target.value; renderUiLivePreview(); });
        renderUiLivePreview();

        $id('rt-gs-include-tracker')?.addEventListener('change', e => {
            state.includeTracker = !!e.target.checked;
            const trkBlock = $id('rt-gs-tracker-block');
            const driverRow = $id('rt-gs-driver-row');
            const ownerRow = $id('rt-gs-effect-owner-row');
            const bothRow = $id('rt-gs-regen-both-row');
            if (trkBlock) trkBlock.style.display = state.includeTracker ? 'block' : 'none';
            if (driverRow) driverRow.style.display = state.includeTracker ? 'flex' : 'none';
            if (ownerRow) ownerRow.style.display = state.includeTracker ? 'flex' : 'none';
            if (bothRow) bothRow.style.display = state.includeTracker ? 'flex' : 'none';
        });

        $id('rt-gs-driver-time')?.addEventListener('change', e => { state.driverTime = !!e.target.checked; });
        $id('rt-gs-driver-gm')?.addEventListener('change', e => { state.driverGmAnnotation = !!e.target.checked; });
        $id('rt-gs-driver-fact')?.addEventListener('change', e => { state.driverStatedFact = !!e.target.checked; });

        document.querySelectorAll('input[name="rt_gs_effect_owner"]').forEach(el => {
            el.addEventListener('change', () => {
                const checked = document.querySelector('input[name="rt_gs_effect_owner"]:checked');
                if (checked) state.effectOwner = checked.value;
            });
        });
        document.querySelectorAll('input[name="rt_gs_save_mode"]').forEach(el => {
            el.addEventListener('change', () => {
                const checked = document.querySelector('input[name="rt_gs_save_mode"]:checked');
                if (checked) state.saveMode = checked.value;
            });
        });
        state.saveMode = 'apply';

        const regenGmBtn = $id('rt-gs-regen-gm');
        const regenTrkBtn = $id('rt-gs-regen-tracker');
        const regenBothBtn = $id('rt-gs-regen-both');
        const iterateBtn = $id('rt-gs-iterate');

        const setPreviewBusy = (busy) => {
            if (regenGmBtn) regenGmBtn.disabled = busy;
            if (regenTrkBtn) regenTrkBtn.disabled = busy;
            if (regenBothBtn) regenBothBtn.disabled = busy;
            if (iterateBtn) iterateBtn.disabled = busy;
        };

        const applyDraftToPreview = (draft) => {
            assertWizardView(wizardViewSignal);
            state.gmContent = draft.gmContent;
            if (state.includeTracker) {
                state.trackerContent = draft.trackerContent;
                if (draft.trackerLabel) state.trackerLabel = draft.trackerLabel;
                if (draft.trackerIcon) state.trackerIcon = draft.trackerIcon;
            }
            const gmTa = $id('rt-gs-gmcontent');
            if (gmTa) gmTa.value = draft.gmContent;
            const trkTa = $id('rt-gs-trkcontent');
            if (trkTa && state.includeTracker) trkTa.value = draft.trackerContent;
            const lblEl = $id('rt-gs-trklabel');
            if (lblEl && draft.trackerLabel) lblEl.value = draft.trackerLabel;
            const iconEl = $id('rt-gs-trkicon');
            if (iconEl && draft.trackerIcon) iconEl.value = draft.trackerIcon;
            renderUiLivePreview();
        };

        if (regenGmBtn) {
            regenGmBtn.addEventListener('click', async () => {
                regenGmBtn.disabled = true;
                regenGmBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
                try {
                    const drivers = { time: state.driverTime, gmAnnotation: state.driverGmAnnotation, statedFact: state.driverStatedFact };
                    assertWizardView(wizardViewSignal);
                    const content = await regenerateGmSection(settings, description || state.name, sanitizeSnakeTag(state.gmTag), drivers, sanitizeUpperTag(state.trackerTag), state.effectOwner, getWizardSystemPrompt());
                    assertWizardView(wizardViewSignal);
                    state.gmContent = content;
                    const ta = $id('rt-gs-gmcontent');
                    if (ta) ta.value = content;
                    toastr['success']('GM section regenerated!', 'Game System Wizard');
                } catch (err) {
                    toastr['error'](`Regeneration failed: ${err.message}`, 'Game System Wizard');
                } finally {
                    regenGmBtn.disabled = false;
                    regenGmBtn.innerHTML = '<i class="fa-solid fa-rotate"></i> Regenerate';
                }
            });
        }
        if (regenTrkBtn) {
            regenTrkBtn.addEventListener('click', async () => {
                regenTrkBtn.disabled = true;
                regenTrkBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
                try {
                    const drivers = { time: state.driverTime, gmAnnotation: state.driverGmAnnotation, statedFact: state.driverStatedFact };
                    assertWizardView(wizardViewSignal);
                    const block = await regenerateTrackerModule(settings, description || state.name, sanitizeUpperTag(state.trackerTag), drivers, state.effectOwner, getWizardSystemPrompt());
                    assertWizardView(wizardViewSignal);
                    state.trackerContent = block.content;
                    if (block.attrs.label) state.trackerLabel = block.attrs.label;
                    if (block.attrs.icon) state.trackerIcon = block.attrs.icon;
                    const ta = $id('rt-gs-trkcontent');
                    if (ta) ta.value = block.content;
                    const lblEl = $id('rt-gs-trklabel');
                    if (lblEl && block.attrs.label) lblEl.value = block.attrs.label;
                    const iconEl = $id('rt-gs-trkicon');
                    if (iconEl && block.attrs.icon) iconEl.value = block.attrs.icon;
                    renderUiLivePreview();
                    toastr['success']('Tracker module regenerated!', 'Game System Wizard');
                } catch (err) {
                    toastr['error'](`Regeneration failed: ${err.message}`, 'Game System Wizard');
                } finally {
                    regenTrkBtn.disabled = false;
                    regenTrkBtn.innerHTML = '<i class="fa-solid fa-rotate"></i> Regenerate';
                }
            });
        }
        if (regenBothBtn) {
            regenBothBtn.addEventListener('click', async () => {
                setPreviewBusy(true);
                regenBothBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Regenerating…';
                try {
                    const drivers = { time: state.driverTime, gmAnnotation: state.driverGmAnnotation, statedFact: state.driverStatedFact };
                    assertWizardView(wizardViewSignal);
                    const both = await regenerateBothHalves(settings, description || state.name, sanitizeSnakeTag(state.gmTag), sanitizeUpperTag(state.trackerTag), drivers, state.effectOwner, getWizardSystemPrompt());
                    applyDraftToPreview(both);
                    toastr['success']('Both halves regenerated together!', 'Game System Wizard');
                } catch (err) {
                    toastr['error'](`Regeneration failed: ${err.message}`, 'Game System Wizard');
                } finally {
                    setPreviewBusy(false);
                    regenBothBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Regenerate Both';
                }
            });
        }
        if (iterateBtn) {
            iterateBtn.addEventListener('click', async () => {
                const feedback = await promptGameSystemIterationFeedback();
                if (!feedback) return;

                setPreviewBusy(true);
                const prevLabel = iterateBtn.innerHTML;
                iterateBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Iterating…';
                try {
                    // Sync any unsaved manual textarea edits before sending to AI.
                    state.gmContent = $id('rt-gs-gmcontent')?.value ?? state.gmContent;
                    state.trackerContent = $id('rt-gs-trkcontent')?.value ?? state.trackerContent;

                    const drivers = { time: state.driverTime, gmAnnotation: state.driverGmAnnotation, statedFact: state.driverStatedFact };
                    assertWizardView(wizardViewSignal);
                    const draft = await iterateGameSystemDraft(settings, {
                        description: description || state.name,
                        iterationFeedback: feedback,
                        gmTag: sanitizeSnakeTag(state.gmTag),
                        gmContent: state.gmContent,
                        includeTracker: state.includeTracker,
                        trackerTag: sanitizeUpperTag(state.trackerTag),
                        trackerContent: state.trackerContent,
                        trackerLabel: state.trackerLabel,
                        drivers,
                        effectOwner: state.effectOwner,
                        systemPrompt: getWizardSystemPrompt(),
                    });
                    applyDraftToPreview(draft);
                    toastr['success']('Draft updated from your feedback!', 'Game System Wizard');
                } catch (err) {
                    toastr['error'](`Iteration failed: ${err.message}`, 'Game System Wizard');
                } finally {
                    setPreviewBusy(false);
                    iterateBtn.innerHTML = prevLabel;
                }
            });
        }
    }, 100);

    /** Popup.show.confirm returns 1 = OK, null = Cancel, 2 = first custom button (Back). */
    const GS_PREVIEW_BACK = 2;

    const previewPopupOptions = {
        okButton: isEdit ? 'Save Changes' : 'Create Game System',
        cancelButton: 'Cancel',
        ...GS_POPUP_LARGE,
    };
    if (allowBack) {
        previewPopupOptions.customButtons = [{ text: 'Back', result: GS_PREVIEW_BACK, icon: 'fa-arrow-left' }];
    }

    const popupResult = await Popup.show.confirm(
        isEdit ? '✏️ Edit Game System' : '🧙 Review Generated Game System',
        html,
        previewPopupOptions
    );
    if (popupResult === null) return null;
    if (popupResult === GS_PREVIEW_BACK) return { back: true };
    if (popupResult !== 1) return null;
    assertWizardView(wizardViewSignal);

    if (!state.name.trim()) {
        toastr['warning']('Please give this game system a name.', 'Game System Wizard');
        return null;
    }
    if (!state.gmContent.trim() && !(state.includeTracker && state.trackerContent.trim())) {
        toastr['warning']('At least a GM section or a tracker module must have content.', 'Game System Wizard');
        return null;
    }
    if (state.includeTracker && !state.driverTime && !state.driverGmAnnotation && !state.driverStatedFact) {
        toastr['warning']('Select at least one way the tracked value changes (time, GM deltas, or stated facts).', 'Game System Wizard');
        return null;
    }

    return {
        name: state.name.trim(),
        icon: state.icon.trim() || '✨',
        includeGm: !!state.gmContent.trim(),
        gmTag: sanitizeSnakeTag(state.gmTag),
        gmContent: state.gmContent.trim(),
        includeTracker: state.includeTracker && !!state.trackerContent.trim(),
        trackerTag: sanitizeUpperTag(state.trackerTag),
        trackerLabel: state.trackerLabel.trim() || state.name.trim(),
        trackerIcon: state.trackerIcon.trim() || '📄',
        trackerContent: state.trackerContent.trim(),
        driverTime: state.driverTime,
        driverGmAnnotation: state.driverGmAnnotation,
        driverStatedFact: state.driverStatedFact,
        effectOwner: state.effectOwner,
        saveMode: state.saveMode || 'apply',
        description,
    };
}

/** Writes a wizard result into the linked customSyspromptLibrary/customFields/gameSystems records. */
async function saveGameSystemFromPreview(result, existingSystemId = null) {
    const settings = getSettings();
    if (!settings.customSyspromptLibrary) settings.customSyspromptLibrary = [];
    if (!settings.customFields) settings.customFields = [];
    if (!settings.gameSystems) settings.gameSystems = [];

    const enabled = result.saveMode === 'apply';
    const existing = existingSystemId ? settings.gameSystems.find(g => g.id === existingSystemId) : null;
    const bundleScope = getChatSetupItemScope(settings, 'gameSystem', existing || { scope: 'chat' });

    // ── GM section half ──
    let syspromptLibraryId = existing?.syspromptLibraryId || null;
    if (result.includeGm) {
        const wrapped = normalizeGmContent(result.gmTag, result.gmContent);
        let libItem = syspromptLibraryId ? settings.customSyspromptLibrary.find(p => p.id === syspromptLibraryId) : null;
        if (libItem) {
            libItem.tag = result.gmTag;
            libItem.content = wrapped;
            libItem.description = `Game System: ${result.name}`;
            libItem.enabled = enabled;
            libItem._chatSetupMember = true;
        } else {
            const isTaken = (tag) => settings.customSyspromptLibrary.some(p => p.tag === tag);
            const finalTag = uniqueTag(result.gmTag, isTaken);
            libItem = {
                id: Date.now().toString(),
                tag: finalTag,
                content: normalizeGmContent(finalTag, result.gmContent),
                enabled,
                icon: 'fa-hat-wizard',
                description: `Game System: ${result.name}`,
                origin: 'wizard',
                scope: bundleScope,
            };
            settings.customSyspromptLibrary.push(libItem);
            syspromptLibraryId = libItem.id;
        }
    } else if (syspromptLibraryId) {
        // User unchecked the GM half during edit — drop the linked library entry.
        settings.customSyspromptLibrary = settings.customSyspromptLibrary.filter(p => p.id !== syspromptLibraryId);
        removeChatSetupCatalogEntries(settings, { syspromptIds: [syspromptLibraryId] });
        syspromptLibraryId = null;
    }

    // ── Tracker module half ──
    let customFieldTag = existing?.customFieldTag || null;
    if (result.includeTracker) {
        let field = customFieldTag ? settings.customFields.find(f => f.tag.toUpperCase() === customFieldTag) : null;
        if (field) {
            field.label = result.trackerLabel;
            field.icon = result.trackerIcon;
            field.prompt = result.trackerContent;
            field.template = extractGameSystemWizardTemplate(result.trackerContent, result.trackerTag);
            field.enabled = enabled;
            field.origin = 'wizard';
            field._chatSetupMember = true;
        } else {
            const isTaken = (tag) => settings.customFields.some(f => f.tag.toUpperCase() === tag) ||
                ['COMBAT', 'CHARACTER', 'PARTY', 'INVENTORY', 'ABILITIES', 'SPELLS', 'XP', 'TIME'].includes(tag);
            const finalTag = uniqueTag(result.trackerTag, isTaken);
            field = {
                tag: finalTag,
                label: result.trackerLabel,
                icon: result.trackerIcon,
                prompt: result.trackerContent,
                template: extractGameSystemWizardTemplate(result.trackerContent, result.trackerTag),
                enabled,
                origin: 'wizard',
                scope: bundleScope,
            };
            settings.customFields.push(field);
            customFieldTag = finalTag;
        }
    } else if (customFieldTag) {
        // User unchecked the tracker half during edit — drop the linked field + its blockOrder slot.
        settings.customFields = settings.customFields.filter(f => f.tag.toUpperCase() !== customFieldTag);
        if (settings.blockOrder) settings.blockOrder = settings.blockOrder.filter(t => t.toUpperCase() !== customFieldTag);
        removeChatSetupCatalogEntries(settings, { customFieldTags: [customFieldTag] });
        customFieldTag = null;
    }

    // ── Bundle record ──
    if (existing) {
        existing.name = result.name;
        existing.icon = result.icon;
        existing.enabled = enabled;
        existing._chatSetupMember = true;
        existing.needsTracker = result.includeTracker;
        existing.driverTime = result.driverTime;
        existing.driverGmAnnotation = result.driverGmAnnotation;
        existing.driverStatedFact = result.driverStatedFact;
        existing.effectOwner = result.effectOwner;
        existing.syspromptLibraryId = syspromptLibraryId;
        existing.customFieldTag = customFieldTag;
        existing.description = result.description || existing.description || '';
    } else {
        settings.gameSystems.push({
            id: Date.now().toString(),
            name: result.name,
            icon: result.icon,
            enabled,
            scope: 'chat',
            needsTracker: result.includeTracker,
            driverTime: result.driverTime,
            driverGmAnnotation: result.driverGmAnnotation,
            driverStatedFact: result.driverStatedFact,
            effectOwner: result.effectOwner,
            syspromptLibraryId,
            customFieldTag,
            description: result.description || '',
            createdAt: Date.now(),
        });
    }

    refreshOrderList();
    return persistGameSystemFields(GAME_SYSTEM_BUNDLE_FIELDS, 'Game system');
}

/** Example mechanic descriptions shown as clickable chips in the wizard prompt UI. */
const WIZARD_EXAMPLE_SYSTEMS = [
    {
        label: '🌾 Farming',
        text: 'A farming sim: crop plots with growth stages over in-world time, soil quality, watering/fertilizer needs, harvest yields, and seasonal planting windows.',
    },
    {
        label: '🔨 Construction',
        text: 'A construction skill: track proficiency and project progress for building/repairing structures — XP from practice, material costs, build stages, and quality of finished work.',
    },
    {
        label: '☢ Radiation',
        text: 'Irradiated zones where the player accumulates RADS the longer they stay, with escalating debuffs at higher exposure.',
    },
    {
        label: '🏛 Reputation',
        text: 'A faction reputation system where standing with each major faction shifts based on visible deeds, quests completed for them, and public betrayals.',
    },
    {
        label: '🍖 Hunger & Thirst',
        text: 'Hunger and thirst as separate meters that drain over time; eating and drinking restore them with rough portion-based recovery.',
    },
    {
        label: '🛠 Crafting',
        text: 'A crafting skill tree: recipe unlocks, material quality tiers, success chance by skill level, and durable crafted gear with rarity.',
    },
    {
        label: '⛽ Vehicle Fuel',
        text: 'Vehicle fuel that drains with travel time/distance, refuels at stations or jerry cans, and strands the vehicle when empty.',
    },
    {
        label: '🧠 Sanity',
        text: 'A sanity/stress meter that drops from horror, isolation, or trauma; recovers with rest, safety, or companionship — with escalating mental-break tiers.',
    },
];

function buildWizardExampleChipsHtml() {
    const chips = WIZARD_EXAMPLE_SYSTEMS.map((ex, i) =>
        `<button type="button" class="rt-gs-wizard-example" data-example-idx="${i}" ` +
        `style="font-size:10px; padding:3px 8px; border-radius:12px; border:1px solid rgba(255,255,255,0.18); ` +
        `background:rgba(255,255,255,0.06); color:inherit; cursor:pointer; opacity:0.85; white-space:nowrap;" ` +
        `title="${escapeHtml(ex.text)}">${escapeHtml(ex.label)}</button>`
    ).join('');
    return `
            <div style="font-size:10px; opacity:0.55; margin-top:2px;">Try an example:</div>
            <div id="rt_gs_wizard_examples" style="display:flex; flex-wrap:wrap; gap:5px;">${chips}</div>`;
}

function bindWizardExampleChips(textarea) {
    if (!textarea) return;
    document.querySelectorAll('.rt-gs-wizard-example').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.getAttribute('data-example-idx') || '-1', 10);
            const ex = WIZARD_EXAMPLE_SYSTEMS[idx];
            if (!ex) return;
            textarea.value = ex.text;
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            textarea.focus();
        });
    });
}

/** @returns {Promise<{description: string, systemPrompt: string}|null>} User's mechanic description + wizard system prompt, or null if cancelled. */
async function promptGameSystemWizardDescription(initialDescription = '') {
    const { Popup } = SillyTavern.getContext();
    const settings = getSettings();
    let description = initialDescription;
    let systemPrompt = getEffectiveWizardSystemPrompt(settings);
    let contextPrefs = normalizeGameSystemWizardContextPrefs(settings);

    const inputHtml = `
        <div style="display:flex; flex-direction:column; gap:10px; width:100%; box-sizing:border-box; text-align:left;">
            <div style="font-size:13px; opacity:0.9; font-weight:bold;">🧙 Game System Wizard</div>
            <div style="font-size:11px; opacity:0.7; line-height:1.4;">
                Describe ONE mechanic or system in plain language. The wizard will draft a matching GM sysprompt section and, if the mechanic needs persistent state, a linked tracker module — both editable before saving.
            </div>
            <textarea id="rt_gs_wizard_desc" rows="4" class="text_pole"
                style="font-size:12px; resize:vertical; width:100%;"
                placeholder="Example: Irradiated zones where the player accumulates RADS the longer they stay, with escalating debuffs at higher exposure.">${escapeHtml(initialDescription)}</textarea>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 10px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.12);">
                <span style="font-size:11px; font-weight:bold; opacity:0.85;">Context</span>
                <span style="font-size:10px; opacity:0.6;">Last</span>
                <input id="rt_gs_wizard_lookback" type="number" min="0" max="200" step="1" value="${contextPrefs.lookback}" class="text_pole"
                    style="width:72px; font-size:11px;" aria-label="Game System Wizard story lookback message count">
                <span style="font-size:10px; opacity:0.6;">chat messages</span>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_wizard_lookback_all" type="checkbox" ${contextPrefs.lookbackAll ? 'checked' : ''}>
                    <span>Entire chat</span>
                </label>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_wizard_inject_lore" type="checkbox" ${contextPrefs.injectLore ? 'checked' : ''}>
                    <span>Lorebook Agent lore</span>
                </label>
                <label style="display:flex; align-items:center; gap:5px; font-size:11px; cursor:pointer;">
                    <input id="rt_gs_wizard_inject_memo" type="checkbox" ${contextPrefs.injectMemo ? 'checked' : ''}>
                    <span>State Tracker memo</span>
                </label>
                <span style="font-size:10px; opacity:0.5; flex-basis:100%;">Use these when asking the Wizard to invent a system from the current campaign. Set lookback to 0 for no chat history.</span>
            </div>
            ${renderGameSystemWizardModuleExamplePickerHtml(settings, {
                idPrefix: 'rt_gs_wizard',
                injectEnabled: contextPrefs.injectModulePrompts,
                selectedKeys: contextPrefs.moduleExampleKeys,
            })}
            ${buildWizardExampleChipsHtml()}
            ${buildWizardPromptEditorHtml('rt_gs_wizard_system_prompt', getEffectiveWizardSystemPrompt(settings))}
        </div>
    `;

    setTimeout(() => {
        bindWizardPromptEditor(settings, 'rt_gs_wizard_system_prompt');
        const ta = document.getElementById('rt_gs_wizard_desc');
        const promptTa = document.getElementById('rt_gs_wizard_system_prompt');
        const lookbackInput = document.getElementById('rt_gs_wizard_lookback');
        const lookbackAllInput = document.getElementById('rt_gs_wizard_lookback_all');
        const loreInput = document.getElementById('rt_gs_wizard_inject_lore');
        const memoInput = document.getElementById('rt_gs_wizard_inject_memo');
        const wizardRoot = document.getElementById('rt_gs_wizard_desc')?.closest('div')?.parentElement;
        bindGameSystemWizardModuleExamplePicker(wizardRoot, 'rt_gs_wizard');
        bindWizardExampleChips(ta);
        if (ta) {
            if (!description) description = ta.value.trim();
            ta.addEventListener('input', () => { description = ta.value.trim(); });
        }
        const syncPrompt = () => {
            systemPrompt = getEffectiveWizardSystemPrompt(settings, promptTa?.value || '');
        };
        syncPrompt();
        promptTa?.addEventListener('input', syncPrompt);
        promptTa?.addEventListener('change', syncPrompt);
        const syncContextPrefs = () => {
            contextPrefs = normalizeGameSystemWizardContextPrefs({
                gameSystemWizardLookback: lookbackInput?.value,
                gameSystemWizardLookbackAll: !!lookbackAllInput?.checked,
                gameSystemWizardInjectLore: !!loreInput?.checked,
                gameSystemWizardInjectMemo: !!memoInput?.checked,
                gameSystemWizardInjectModulePrompts: !!wizardRoot?.querySelector('#rt_gs_wizard_inject_modules')?.checked,
                gameSystemWizardModuleExampleKeys: readGameSystemWizardModuleExampleKeysFromUi(wizardRoot),
            });
            if (lookbackInput) {
                lookbackInput.value = String(contextPrefs.lookback);
                lookbackInput.disabled = contextPrefs.lookbackAll;
            }
        };
        lookbackInput?.addEventListener('input', syncContextPrefs);
        lookbackInput?.addEventListener('change', syncContextPrefs);
        lookbackInput?.addEventListener('blur', syncContextPrefs);
        lookbackAllInput?.addEventListener('change', syncContextPrefs);
        loreInput?.addEventListener('change', syncContextPrefs);
        memoInput?.addEventListener('change', syncContextPrefs);
        wizardRoot?.querySelector('#rt_gs_wizard_inject_modules')?.addEventListener('change', syncContextPrefs);
        wizardRoot?.querySelectorAll('input[data-module-example-key]').forEach(box => {
            box.addEventListener('change', syncContextPrefs);
        });
        syncContextPrefs();
    }, 100);

    const inputResult = await Popup.show.confirm('🧙 Game System Wizard', inputHtml, { okButton: 'Generate', cancelButton: 'Cancel', ...GS_POPUP_LARGE });
    if (!inputResult) return null;
    settings.gameSystemWizardLookback = contextPrefs.lookback;
    settings.gameSystemWizardLookbackAll = contextPrefs.lookbackAll;
    settings.gameSystemWizardInjectLore = contextPrefs.injectLore;
    settings.gameSystemWizardInjectMemo = contextPrefs.injectMemo;
    settings.gameSystemWizardInjectModulePrompts = contextPrefs.injectModulePrompts;
    settings.gameSystemWizardModuleExampleKeys = contextPrefs.moduleExampleKeys;
    const saved = await persistGameSystemFields(WIZARD_CONTEXT_FIELDS, 'Wizard context');
    if (!saved) return null;
    const promptTa = document.getElementById('rt_gs_wizard_system_prompt');
    if (promptTa) {
        const promptSaved = await persistWizardSystemPrompt(settings, promptTa.value, 0);
        if (promptSaved === false) return null;
        systemPrompt = getEffectiveWizardSystemPrompt(settings, promptTa.value);
    }
    if (!description) {
        const ta = document.getElementById('rt_gs_wizard_desc');
        description = ta?.value?.trim() || '';
    }
    if (!description) {
        toastr['warning']('Please describe the mechanic/system you want.', 'Game System Wizard');
        return null;
    }
    return { description, systemPrompt };
}

/**
 * Opens the Game System Wizard. Pass an existing settings.gameSystems[] entry
 * to edit it in place instead of creating a new one.
 */
export async function openGameSystemWizard(existingSystem = null) {
    const wizardViewSignal = getChatViewSignal();
    const settings = getSettings();

    if (existingSystem) {
        const lib = existingSystem.syspromptLibraryId
            ? (settings.customSyspromptLibrary || []).find(p => p.id === existingSystem.syspromptLibraryId)
            : null;
        const field = existingSystem.customFieldTag
            ? (settings.customFields || []).find(f => f.tag.toUpperCase() === existingSystem.customFieldTag)
            : null;
        const existingDrivers = normalizeDrivers(existingSystem);
        const parsed = {
            name: existingSystem.name,
            icon: existingSystem.icon,
            needsTracker: existingSystem.needsTracker,
            driverTime: existingDrivers.time,
            driverGmAnnotation: existingDrivers.gmAnnotation,
            driverStatedFact: existingDrivers.statedFact,
            effectOwner: existingSystem.effectOwner || 'tracker',
            includeGm: !!lib,
            gmTag: lib?.tag || sanitizeSnakeTag(existingSystem.name),
            gmContent: lib?.content || '',
            trackerTag: field?.tag?.toUpperCase() || sanitizeUpperTag(existingSystem.name),
            trackerLabel: field?.label || existingSystem.name,
            trackerIcon: field?.icon || existingSystem.icon,
            trackerContent: field?.prompt || '',
        };
        const description = existingSystem.description || '';
        const result = await showGameSystemPreview(parsed, { description, isEdit: true });
        if (!result || result.back) return;

        assertWizardView(wizardViewSignal);
        const saved = await saveGameSystemFromPreview(result, existingSystem.id);
        if (!saved) return;
        if (result.saveMode === 'apply') await autoApplySysprompt(true);
        toastr['success'](`Game System "${result.name}" saved! ✅`, 'Game System Wizard');
        return;
    }

    // New system: describe → generate → preview loop (Back returns to describe with text preserved).
    let description = '';
    while (true) {
        const wizardInput = await promptGameSystemWizardDescription(description);
        if (!wizardInput) return;
        assertWizardView(wizardViewSignal);
        description = wizardInput.description;
        const wizardSystemPrompt = wizardInput.systemPrompt;

        toastr['info']('Designing your game system with AI...', 'Game System Wizard', { timeOut: 3000 });
        const $btn = $('#rpg_tracker_btn_game_system_wizard');
        const oldHtml = $btn.html();
        $btn.prop('disabled', true).addClass('loading').html('<i class="fa-solid fa-spinner fa-spin"></i> Generating...');

        let parsed;
        try {
            parsed = await generateGameSystemDraft(settings, description, wizardSystemPrompt);
        } catch (err) {
            console.error('[RPG Tracker] Game System Wizard error:', err);
            toastr['error'](`Failed to generate game system: ${err.message}`, 'Game System Wizard');
            continue;
        } finally {
            $btn.prop('disabled', false).removeClass('loading').html(oldHtml);
        }

        while (true) {
            const result = await showGameSystemPreview(parsed, { description, isEdit: false, allowBack: true });
            if (!result) return;
            if (result.back) break;

            assertWizardView(wizardViewSignal);
            const saved = await saveGameSystemFromPreview(result, null);
            if (!saved) return;
            if (result.saveMode === 'apply') await autoApplySysprompt(true);
            toastr['success'](`Game System "${result.name}" saved! ✅`, 'Game System Wizard');
            return;
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Manage Game Systems — list/toggle/edit/delete/export/import bundles
// ─────────────────────────────────────────────────────────────────────────

function badgeForSystem(gs) {
    const shape = (gs.syspromptLibraryId && gs.customFieldTag) ? 'GM + Tracker' : (gs.customFieldTag ? 'Tracker' : 'GM');
    if (!gs.customFieldTag) return shape;
    const d = normalizeDrivers(gs);
    const labels = [];
    if (d.time) labels.push('auto-tick');
    if (d.gmAnnotation) labels.push('GM deltas');
    if (d.statedFact) labels.push('stated facts');
    return `${shape} · ${labels.join(' + ')}`;
}

/** Serializes a bundle back into the shareable tag-based text blob. */
export function exportGameSystemToText(gs) {
    const settings = getSettings();
    const lib = gs.syspromptLibraryId ? (settings.customSyspromptLibrary || []).find(p => p.id === gs.syspromptLibraryId) : null;
    const field = gs.customFieldTag ? (settings.customFields || []).find(f => f.tag.toUpperCase() === gs.customFieldTag) : null;
    const d = normalizeDrivers(gs);

    let out = `<meta name="${gs.name.replace(/"/g, '&quot;')}" icon="${(gs.icon || '').replace(/"/g, '&quot;')}" needs_tracker="${!!field}" driver_time="${d.time}" driver_gm_annotation="${d.gmAnnotation}" driver_stated_fact="${d.statedFact}" effect_owner="${gs.effectOwner || 'tracker'}"/>\n`;
    if (lib) {
        out += `<gm_section tag="${lib.tag}">\n${lib.content}\n</gm_section>\n`;
    }
    if (field) {
        out += `<tracker_module tag="${field.tag.toUpperCase()}" label="${(field.label || '').replace(/"/g, '&quot;')}" icon="${(field.icon || '').replace(/"/g, '&quot;')}">\n${field.prompt}\n</tracker_module>\n`;
    }
    return out.trim();
}

async function showExportPopup(text) {
    const { Popup } = SillyTavern.getContext();
    const html = `
        <div style="display:flex; flex-direction:column; gap:8px; text-align:left;">
            <div style="font-size:11px; opacity:0.7;">Copy this text to share the Game System, or paste it back in via Import.</div>
            <textarea id="rt-gs-export-text" readonly class="text_pole" rows="20" style="${GS_TEXTAREA_EXPORT_STYLE}">${escapeHtml(text)}</textarea>
        </div>
    `;
    await Popup.show.confirm('📤 Export Game System', html, { okButton: 'Close', cancelButton: false, ...GS_POPUP_LARGE });
}

async function showImportPopup() {
    const { Popup } = SillyTavern.getContext();
    let pasted = '';
    const html = `
        <div style="display:flex; flex-direction:column; gap:8px; text-align:left;">
            <div style="font-size:11px; opacity:0.7;">Paste an exported Game System text blob below.</div>
            <textarea id="rt-gs-import-text" class="text_pole" rows="20" style="${GS_TEXTAREA_EXPORT_STYLE}" placeholder="<meta .../>&#10;<gm_section ...>...&#10;<tracker_module ...>..."></textarea>
        </div>
    `;
    setTimeout(() => {
        const ta = document.getElementById('rt-gs-import-text');
        if (ta) ta.addEventListener('input', e => { pasted = e.target.value; });
    }, 100);
    const ok = await Popup.show.confirm('📥 Import Game System', html, { okButton: 'Preview', cancelButton: 'Cancel', ...GS_POPUP_LARGE });
    return ok ? pasted.trim() : null;
}

export async function importGameSystem() {
    const text = await showImportPopup();
    if (!text) return;
    let parsed;
    try {
        const names = await getPlayerMacroReplacementNames();
        parsed = parseWizardResponse(text, names);
    } catch (err) {
        toastr['error'](`Could not parse import text: ${err.message}`, 'Game Systems');
        return;
    }
    const result = await showGameSystemPreview(parsed, { description: '', isEdit: false });
    if (!result) return;
    const saved = await saveGameSystemFromPreview(result, null);
    if (!saved) return;
    if (result.saveMode === 'apply') await autoApplySysprompt(true);
    toastr['success'](`Game System "${result.name}" imported! ✅`, 'Game Systems');
}

/**
 * Enables/disables a Game System bundle and its linked GM section + tracker
 * module together. Shared by Manage Game Systems and the Control Room's
 * wizard-badged rows so both stay perfectly in sync.
 */
export async function setGameSystemEnabled(gs, enabled, options = {}) {
    const { deferPersistence = false } = options;
    const settings = getSettings();
    setChatSetupItemEnabled(settings, 'gameSystem', gs, enabled);
    if (deferPersistence) return;
    const saved = await persistGameSystemFields(GAME_SYSTEM_BUNDLE_FIELDS, 'Game system');
    if (!saved) return;
    refreshOrderList();
    refreshRenderedView();
    await autoApplySysprompt(true);
}

/**
 * Deletes a Game System bundle (GM section + tracker module + order entry)
 * after user confirmation. Shared by Manage Game Systems and the Control
 * Room's wizard-badged rows. Returns true if the deletion went through.
 */
export async function deleteGameSystemWithConfirm(gs, options = {}) {
    const { deferPersistence = false } = options;
    if (!confirm(`Delete the Game System "${gs.name}"? This removes both its GM section and tracker module. This cannot be undone.`)) return false;
    const settings = getSettings();
    removeChatSetupCatalogEntries(settings, {
        customFieldTags: gs.customFieldTag ? [gs.customFieldTag] : [],
        syspromptIds: gs.syspromptLibraryId ? [gs.syspromptLibraryId] : [],
        gameSystemIds: [gs.id],
    });
    if (gs.syspromptLibraryId) {
        settings.customSyspromptLibrary = (settings.customSyspromptLibrary || []).filter(p => p.id !== gs.syspromptLibraryId);
        if (settings.syspromptSectionOrder) {
            settings.syspromptSectionOrder = settings.syspromptSectionOrder.filter(k => k !== `lib:${gs.syspromptLibraryId}`);
        }
    }
    if (gs.customFieldTag) {
        settings.customFields = (settings.customFields || []).filter(f => f.tag.toUpperCase() !== gs.customFieldTag);
        if (settings.blockOrder) settings.blockOrder = settings.blockOrder.filter(t => t.toUpperCase() !== gs.customFieldTag);
    }
    settings.gameSystems = (settings.gameSystems || []).filter(g => g.id !== gs.id);
    if (deferPersistence) return true;
    const saved = await persistGameSystemFields(GAME_SYSTEM_BUNDLE_FIELDS, 'Game system');
    if (!saved) return false;
    refreshOrderList();
    refreshRenderedView();
    await autoApplySysprompt(true);
    toastr['info'](`Game System "${gs.name}" deleted.`, 'Game Systems');
    return true;
}

export async function openManageGameSystems() {
    const { Popup } = SillyTavern.getContext();
    const settings = getSettings();
    if (!settings.gameSystems) settings.gameSystems = [];

    const generateListHtml = () => {
        if (settings.gameSystems.length === 0) {
            return `<div style="text-align:center; padding:30px; opacity:0.5; font-style:italic;">No Game Systems yet. Use the Wizard to create one.</div>`;
        }
        return '<div style="display:flex; flex-direction:column; gap:8px;">' + settings.gameSystems.map((gs, index) => `
            <div class="rt-gs-item" data-index="${index}" style="display:flex; align-items:center; flex-wrap:wrap; gap:10px; border:1px solid rgba(255,255,255,0.1); border-radius:6px; background:rgba(0,0,0,0.2); padding:10px;">
                <div style="font-size:18px; width:26px; text-align:center;">${escapeHtml(gs.icon || '✨')}</div>
                <div style="flex:1; min-width:0;">
                    <div style="font-weight:bold; font-size:13px;">${escapeHtml(gs.name)}</div>
                    <div style="font-size:10px; opacity:0.6; text-transform:uppercase; letter-spacing:0.5px;">${badgeForSystem(gs)}</div>
                </div>
                <select class="rt-gs-scope text_pole" data-index="${index}" title="Global shares this bundle's enabled state across every chat. Chat-bound remembers activation separately for each chat." style="width:auto; max-width:105px; height:26px; font-size:9px; padding:1px 4px;">
                    <option value="chat" ${getChatSetupItemScope(settings, 'gameSystem', gs) === 'chat' ? 'selected' : ''}>CHAT-BOUND</option>
                    <option value="global" ${getChatSetupItemScope(settings, 'gameSystem', gs) === 'global' ? 'selected' : ''}>GLOBAL</option>
                </select>
                <label class="checkbox_label" style="margin:0; font-size:11px;">
                    <input type="checkbox" class="rt-gs-toggle" data-index="${index}" ${gs.enabled ? 'checked' : ''}>
                    <span>Enable</span>
                </label>
                <button class="rt-gs-edit" data-index="${index}" style="background:none; border:none; color:#88bbff; cursor:pointer; padding:4px;" title="Edit"><i class="fa-solid fa-pen-to-square"></i></button>
                <button class="rt-gs-export" data-index="${index}" style="background:none; border:none; color:#aaddff; cursor:pointer; padding:4px;" title="Export"><i class="fa-solid fa-file-export"></i></button>
                <button class="rt-gs-delete" data-index="${index}" style="background:none; border:none; color:#ff5555; cursor:pointer; padding:4px;" title="Delete"><i class="fa-solid fa-trash-can"></i></button>
            </div>
        `).join('') + '</div>';
    };

    const html = `
        <div id="rt-gs-manage-container" style="display:flex; flex-direction:column; gap:12px; width:100%; box-sizing:border-box; max-height:85vh;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
                <div style="font-size:11px; opacity:0.8; line-height:1.4;">Manage Game System bundles. Enabled state and scope apply to the linked GM section and tracker module together. Global bundles share one enabled state across every chat; Chat-bound bundles remember activation per chat.</div>
                <button id="rt_gs_btn_import" class="menu_button interactable" style="white-space:nowrap; margin-left:10px; font-size:11px; padding:4px 8px;">
                    <i class="fa-solid fa-file-import"></i> Import
                </button>
            </div>
            <div id="rt-gs-manage-list-wrap" style="overflow-y:auto; padding-right:10px; flex:1;">
                ${generateListHtml()}
            </div>
        </div>
    `;

    setTimeout(() => {
        const container = document.getElementById('rt-gs-manage-container');
        if (!container) return;

        const bindEvents = () => {
            const wrap = document.getElementById('rt-gs-manage-list-wrap');
            if (!wrap) return;

            wrap.querySelectorAll('.rt-gs-toggle').forEach(el => {
                el.addEventListener('change', async (e) => {
                    const idx = parseInt(e.target.dataset.index);
                    const gs = settings.gameSystems[idx];
                    await setGameSystemEnabled(gs, e.target.checked);
                });
            });

            wrap.querySelectorAll('.rt-gs-scope').forEach(el => {
                el.addEventListener('change', async (e) => {
                    const idx = parseInt(e.target.dataset.index);
                    const gs = settings.gameSystems[idx];
                    setChatSetupItemScope(settings, 'gameSystem', gs, e.target.value);
                    const saved = await persistGameSystemFields(GAME_SYSTEM_BUNDLE_FIELDS, 'Game system scope');
                    if (!saved) return;
                    refreshOrderList();
                    const w = document.getElementById('rt-gs-manage-list-wrap');
                    if (w) { w.innerHTML = generateListHtml(); bindEvents(); }
                });
            });

            wrap.querySelectorAll('.rt-gs-edit').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const idx = parseInt(e.currentTarget.dataset.index);
                    const gs = settings.gameSystems[idx];
                    await openGameSystemWizard(gs);
                    const w = document.getElementById('rt-gs-manage-list-wrap');
                    if (w) { w.innerHTML = generateListHtml(); bindEvents(); }
                });
            });

            wrap.querySelectorAll('.rt-gs-export').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const idx = parseInt(e.currentTarget.dataset.index);
                    const gs = settings.gameSystems[idx];
                    await showExportPopup(exportGameSystemToText(gs));
                });
            });

            wrap.querySelectorAll('.rt-gs-delete').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const idx = parseInt(e.currentTarget.dataset.index);
                    const gs = settings.gameSystems[idx];
                    const deleted = await deleteGameSystemWithConfirm(gs);
                    if (!deleted) return;
                    const w = document.getElementById('rt-gs-manage-list-wrap');
                    if (w) { w.innerHTML = generateListHtml(); bindEvents(); }
                });
            });
        };
        bindEvents();

        const importBtn = document.getElementById('rt_gs_btn_import');
        if (importBtn) {
            importBtn.addEventListener('click', async () => {
                await importGameSystem();
                const w = document.getElementById('rt-gs-manage-list-wrap');
                if (w) { w.innerHTML = generateListHtml(); bindEvents(); }
            });
        }
    }, 100);

    await Popup.show.confirm('🧩 Manage Game Systems', html, { okButton: 'Close', cancelButton: false, ...GS_POPUP_LARGE });
}

// ─────────────────────────────────────────────────────────────────────────
// Unlock Base Sections — fully override a built-in sysprompt.txt section
// ─────────────────────────────────────────────────────────────────────────

export async function unlockBaseSection(tag, options = {}) {
    const { deferPersistence = false } = options;
    const settings = getSettings();
    if (isSectionUnlocked(settings, tag)) {
        toastr['info'](`<${tag}> is already unlocked.`, 'Game Systems');
        return;
    }

    let raw;
    try {
        raw = await fetchBaseSyspromptRaw(settings);
    } catch (err) {
        toastr['error']('Could not fetch sysprompt.txt.', 'Game Systems');
        return;
    }
    const sections = extractTopLevelSections(raw);
    const found = sections.find(s => s.tag === tag);
    const seedContent = `<${tag}>\n${(found ? found.content : '').trim()}\n</${tag}>`;

    if (!settings.customSyspromptLibrary) settings.customSyspromptLibrary = [];
    settings.customSyspromptLibrary.push({
        id: Date.now().toString(),
        tag,
        content: seedContent,
        enabled: true,
        scope: 'chat',
        icon: 'fa-lock-open',
        description: `Unlocked override of <${tag}>`,
        origin: 'unlocked_base',
        baseTag: tag,
    });

    if (!settings.syspromptModules) settings.syspromptModules = {};
    settings.syspromptModules[tag] = false;

    const saved = await persistSyspromptChanges(deferPersistence);
    if (!deferPersistence) syncNarratorToggleUi(tag, settings);
    if (saved && !deferPersistence) {
        toastr['success'](`<${tag}> unlocked for customization.`, 'Game Systems');
    }
}

export async function relockBaseSection(tag, options = {}) {
    const { deferPersistence = false } = options;
    const settings = getSettings();
    const activeOverride = findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, tag);
    const removedIds = activeOverride ? [activeOverride.id] : [];
    settings.customSyspromptLibrary = (settings.customSyspromptLibrary || [])
        .filter(p => p !== activeOverride);
    removeChatSetupCatalogEntries(settings, { syspromptIds: removedIds });

    if (!settings.syspromptModules) settings.syspromptModules = {};
    if (tag in KNOWN_TOGGLE_DEFAULTS) {
        settings.syspromptModules[tag] = KNOWN_TOGGLE_DEFAULTS[tag];
    } else {
        delete settings.syspromptModules[tag];
    }

    const saved = await persistSyspromptChanges(deferPersistence);
    if (!deferPersistence) syncNarratorToggleUi(tag, settings);
    if (saved && !deferPersistence) {
        toastr['success'](`<${tag}> re-locked and restored to default.`, 'Game Systems');
    }
}

export async function editUnlockedSection(tag, options = {}) {
    const wizardViewSignal = getChatViewSignal();
    const { deferPersistence = false } = options;
    const settings = getSettings();
    const item = findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, tag);
    if (!item) return;

    const generateSection = async (description) => {
        assertWizardView(wizardViewSignal);
        const result = await generateGameSystemPreview({ kind: 'game-system', mode: 'section-edit', description, targetId: item.id, gmTag: tag });
        assertWizardView(wizardViewSignal);
        return result.section;
    };

    const result = await showSectionEditor({
        mode: 'edit',
        tag,
        description: item.description,
        content: item.content,
        onRegenerate: generateSection,
    });
    if (!result) return;

    assertWizardView(wizardViewSignal);
    item.content = normalizeGmContent(tag, result.content);
    item.description = result.description || item.description;
    const saved = await persistSyspromptChanges(deferPersistence);
    if (saved && !deferPersistence) {
        toastr['success'](`<${tag}> updated.`, 'Game Systems');
    }
}

// ─────────────────────────────────────────────────────────────────────────
// System Prompt Control Room — unified reorder/toggle/add/unlock popup.
// Replaces "Unlock Base Sections" + "Advanced: Manual Sysprompt Sections"
// with one drag-and-drop-reorderable list of every top-level sysprompt
// section (built-in and custom), with AI Builder / Add Manually / Reset
// folded in as toolbar actions.
// ─────────────────────────────────────────────────────────────────────────

function buildWizardControlRoomSubtext(gs, settings) {
    if (!gs) return '';
    const field = gs.customFieldTag
        ? (settings.customFields || []).find(f => f.tag.toUpperCase() === gs.customFieldTag.toUpperCase())
        : null;
    if (!field) {
        return gs.name ? `Game System: ${gs.name}` : '';
    }
    const trackerName = (field.label || field.tag || gs.name || '').trim();
    let text = `Game System: ${gs.name || trackerName}`;
    if (trackerName && trackerName !== gs.name) {
        text += ` · Tracker: ${trackerName}`;
    }
    return text;
}

function controlRoomRowIcon(row) {
    if (row.kind === 'base') return `<i class="fa-solid fa-lock" style="width:20px; text-align:center; opacity:0.5;"></i>`;
    if (row.kind === 'unlocked') return `<i class="fa-solid fa-lock-open" style="width:20px; text-align:center; color:#ffb43c;"></i>`;
    if (row.kind === 'wizard') return `<div style="font-size:15px; width:20px; text-align:center;">🧙</div>`;
    return `<i class="fa-solid ${row.icon || 'fa-puzzle-piece'}" style="width:20px; text-align:center; color:var(--rt-accent, #5588ff);"></i>`;
}

function controlRoomRowBadge(row) {
    if (row.kind === 'unlocked') {
        return `<span style="font-size:9px; padding:1px 5px; border-radius:3px; margin-left:6px; background:rgba(255,180,60,0.2); color:#ffb43c;" title="Unlocked override of a built-in section">UNLOCKED</span>`;
    }
    if (row.kind === 'wizard') {
        return `<span style="font-size:9px; padding:1px 5px; border-radius:3px; margin-left:6px; background:rgba(180,100,255,0.2); color:#c9a0ff;" title="Created via Game System Wizard — Edit/Delete redirect there to stay in sync with the linked tracker module">WIZARD</span>`;
    }
    return '';
}

function controlRoomRowActions(row) {
    if (row.kind === 'base') {
        return `<button class="rt-cr-unlock menu_button interactable" data-tag="${escapeHtml(row.tag)}" style="font-size:11px; padding:2px 8px; white-space:nowrap; background:rgba(255,180,60,0.15); border-color:rgba(255,180,60,0.4);">Unlock</button>`;
    }
    if (row.kind === 'unlocked') {
        return `
            <button class="rt-cr-edit-unlocked" data-tag="${escapeHtml(row.tag)}" style="background:none; border:none; color:#88bbff; cursor:pointer; padding:4px;" title="Edit override"><i class="fa-solid fa-pen-to-square"></i></button>
            <button class="rt-cr-relock menu_button interactable" data-tag="${escapeHtml(row.tag)}" style="font-size:11px; padding:2px 8px; white-space:nowrap;">Re-lock</button>`;
    }
    if (row.kind === 'wizard') {
        return `
            <button class="rt-cr-edit-wizard" data-libid="${escapeHtml(row.libId)}" style="background:none; border:none; color:#88bbff; cursor:pointer; padding:4px;" title="Edit in Game System Wizard"><i class="fa-solid fa-pen-to-square"></i></button>
            <button class="rt-cr-delete-wizard" data-libid="${escapeHtml(row.libId)}" style="background:none; border:none; color:#ff5555; cursor:pointer; padding:4px;" title="Delete Game System (removes tracker module too)"><i class="fa-solid fa-trash-can"></i></button>`;
    }
    return `
        <button class="rt-cr-edit-custom" data-libid="${escapeHtml(row.libId)}" style="background:none; border:none; color:#88bbff; cursor:pointer; padding:4px;" title="Edit Section"><i class="fa-solid fa-pen-to-square"></i></button>
        <button class="rt-cr-delete-custom" data-libid="${escapeHtml(row.libId)}" style="background:none; border:none; color:#ff5555; cursor:pointer; padding:4px;" title="Delete Section"><i class="fa-solid fa-trash-can"></i></button>`;
}

function controlRoomRowScope(row) {
    if (!row.scope) return '';
    const label = row.scope === 'global' ? 'GLOBAL' : 'CHAT-BOUND';
    if (row.scopeInherited) {
        return `<span title="${escapeHtml(`${label} scope inherited from Game System "${row.scopeOwnerName || 'Game System'}". Change it in Manage Game Systems.`)}" style="font-size:9px;padding:2px 5px;border-radius:3px;white-space:nowrap;background:rgba(180,100,255,0.13);color:#c9a0ff;border:1px solid rgba(180,100,255,0.25);">${label}</span>`;
    }
    return `
        <select class="rt-cr-scope text_pole" data-key="${escapeHtml(row.key)}" title="Global shares this snippet's enabled state across every chat. Chat-bound remembers activation separately for each chat." style="width:auto;max-width:105px;height:24px;font-size:9px;padding:1px 4px;">
            <option value="chat" ${row.scope === 'chat' ? 'selected' : ''}>CHAT-BOUND</option>
            <option value="global" ${row.scope === 'global' ? 'selected' : ''}>GLOBAL</option>
        </select>`;
}

function renderControlRoomRow(row) {
    return `
        <div class="rt-cr-row" data-key="${escapeHtml(row.key)}" style="opacity:${row.enabled ? '1' : '0.55'};">
            <div class="rt-cr-row-main">
                <i class="fa-solid fa-grip-vertical rt-cr-row-grip" aria-hidden="true"></i>
                <span class="rt-cr-row-icon">${controlRoomRowIcon(row)}</span>
                <div class="rt-cr-row-body">
                    <div class="rt-cr-row-label">${escapeHtml(row.label)}${controlRoomRowBadge(row)}</div>
                    ${row.description ? `<div class="rt-cr-row-desc" title="${escapeHtml(row.description)}">${escapeHtml(row.description)}</div>` : ''}
                </div>
            </div>
            <div class="rt-cr-row-controls">
                ${controlRoomRowScope(row)}
                <label class="checkbox_label rt-cr-row-enable">
                    <input type="checkbox" class="rt-cr-enable" data-key="${escapeHtml(row.key)}" ${row.enabled ? 'checked' : ''}>
                    <span>Enabled</span>
                </label>
                <div class="rt-cr-row-actions">${controlRoomRowActions(row)}</div>
            </div>
        </div>
    `;
}

export async function openSystemPromptControlRoom() {
    const { Popup } = SillyTavern.getContext();
    const settings = getSettings();
    let initialSnapshot = snapshotControlRoomSettings(settings);
    const deferOpts = { deferPersistence: true };
    const isDirty = () => JSON.stringify(snapshotControlRoomSettings(settings)) !== JSON.stringify(initialSnapshot);

    let raw;
    try {
        raw = await fetchBaseSyspromptRaw(settings);
    } catch (err) {
        toastr['error']('Could not fetch sysprompt.txt.', 'System Prompt Control Room');
        return;
    }
    const baseSections = extractTopLevelSections(raw);
    const baseSectionMap = new Map(baseSections.map(s => [s.tag, s.content]));

    const getRows = () => {
        const order = normalizeSectionOrder(settings, baseSections);
        return order.map(key => getSectionRowDescriptor(key, settings, baseSectionMap)).filter(Boolean);
    };

    const generateListHtml = () => {
        const rows = getRows();
        if (rows.length === 0) {
            return `<div style="text-align:center; padding:30px; opacity:0.5; font-style:italic;">No sections found.</div>`;
        }
        const activeRows = rows.filter(row => row.enabled);
        const inactiveRows = rows.filter(row => !row.enabled);
        const renderGroup = (label, groupedRows, active) => groupedRows.length ? `
            <div class="rt-cr-pool-heading" style="font-size:10px;font-weight:bold;text-transform:uppercase;letter-spacing:.55px;margin:${active ? '2px' : '10px'} 2px 0;opacity:${active ? '.8' : '.55'};">${label}</div>
            ${groupedRows.map(renderControlRoomRow).join('')}
        ` : '';
        return '<div id="rt-cr-list" style="display:flex; flex-direction:column; gap:8px;">'
            + renderGroup('Active snippets', activeRows, true)
            + renderGroup('Inactive snippet pool', inactiveRows, false)
            + '</div>';
    };

    const html = `
        <div id="rt-cr-container" class="rt-cr-popup-container">
            <div style="font-size:11px; opacity:0.8; line-height:1.4;">
                Drag any row to reorder sections, toggle <b>Enabled</b>, and choose whether standalone snippets are <b>Global</b> or <b>Chat-bound</b>. 🧙 rows inherit both activation and scope from their Game System so the linked tracker module stays in sync.
                <div style="margin-top:4px; opacity:0.75;">Changes are kept in memory until you click <b>Save</b>.</div>
            </div>
            <details id="rt-cr-custom-sysprompt-details" style="border-bottom: 1px dashed rgba(255,255,255,0.1); padding-bottom: 8px;">
                <summary style="font-size: 0.78em; opacity: 0.6; cursor: pointer; outline: none; user-select: none;">Advanced: manage your own system prompt</summary>
                <div style="margin-top: 8px; padding: 8px 10px; border: 1px solid rgba(255,255,255,0.08); border-radius: 6px; background: rgba(0,0,0,0.1);">
                    <label class="checkbox_label" style="margin: 0;">
                        <input id="rpg_tracker_custom_sysprompt" type="checkbox" />
                        <span>Custom Sysprompt Mode</span>
                    </label>
                    <small style="display: block; margin-top: 6px; opacity: 0.6; font-size: 10px; line-height: 1.35;">
                        When enabled, the framework will not write to your system prompt. Section order and toggles are still saved, but nothing is applied to Quick Prompt Main until you turn this off.
                    </small>
                </div>
            </details>
            <div class="rt-cr-toolbar">
                <button id="rt_cr_btn_ai_add" class="menu_button interactable rt-cr-toolbar-btn" style="flex:1; background:rgba(180,100,255,0.15); border-color:rgba(180,100,255,0.4); font-size:11px; padding:4px 8px;">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> AI Builder
                </button>
                <button id="rt_cr_btn_manual_add" class="menu_button interactable rt-cr-toolbar-btn" style="flex:1; background:rgba(80,180,120,0.15); border-color:rgba(80,180,120,0.4); font-size:11px; padding:4px 8px;">
                    <i class="fa-solid fa-plus"></i> Add Manually
                </button>
                <button id="rt_cr_btn_reset" class="menu_button interactable rt-cr-toolbar-icon-btn" style="width:auto; padding:4px 12px; background:rgba(255,100,100,0.15); border-color:rgba(255,100,100,0.4); font-size:11px;" title="Remove all AI/manually-added sections and reset the order to defaults">
                    <i class="fa-solid fa-rotate-left"></i>
                </button>
                <button id="rt_cr_btn_cartridges" class="menu_button interactable rt-cr-toolbar-icon-btn" style="width:auto; padding:4px 12px; background:rgba(100,220,150,0.15); border-color:rgba(100,220,150,0.4); font-size:11px;" title="Save, load, export, or import your entire configuration as a Game Cartridge">
                    <i class="fa-solid fa-compact-disc"></i>
                </button>
            </div>
            <div id="rt-cr-list-wrap" class="rt-cr-list-wrap">
                ${generateListHtml()}
            </div>
        </div>
    `;

    setTimeout(() => {
        const container = document.getElementById('rt-cr-container');
        if (!container) return;

        // Do not rely only on CSS :has() to identify this popup. Older Android
        // WebViews can lack :has() support, leaving the list without a bounded
        // flex parent and making the entire dialog painfully scroll instead.
        container.closest('.popup')?.classList.add('rt-cr-dialogue-popup');

        const customSyspromptCb = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_tracker_custom_sysprompt'));
        const customSyspromptDetails = document.getElementById('rt-cr-custom-sysprompt-details');
        if (customSyspromptCb) {
            customSyspromptCb.checked = !!settings.customSysprompt;
            if (settings.customSysprompt && customSyspromptDetails) customSyspromptDetails.open = true;
            customSyspromptCb.addEventListener('change', function () {
                settings.customSysprompt = !!this.checked;
            });
        }

        const refresh = () => {
            const wrap = document.getElementById('rt-cr-list-wrap');
            if (wrap) wrap.innerHTML = generateListHtml();
            bindEvents();
        };

        const bindEvents = () => {
            const wrap = document.getElementById('rt-cr-list-wrap');
            const list = document.getElementById('rt-cr-list');
            if (!wrap || !list) return;

            // ── Drag-and-drop reorder ──
            const $list = $(list);
            if ($list.sortable('instance') !== undefined) {
                $list.sortable('destroy');
            }
            $list.sortable({
                items: '.rt-cr-row',
                // Dragging is deliberately restricted to the visible grip. On
                // touch devices, a swipe anywhere else in a row is therefore
                // always a normal list scroll; a deliberate long-press on the
                // grip is required before reordering can begin.
                handle: '.rt-cr-row-grip',
                cancel: 'input, textarea, button, select, option, label, a',
                delay: getSortableDelay(),
                start: () => {
                    list.querySelectorAll('.rt-cr-row').forEach(el => { el.style.cursor = 'grabbing'; });
                },
                stop: () => {
                    list.querySelectorAll('.rt-cr-row').forEach(el => { el.style.cursor = 'grab'; });
                    settings.syspromptSectionOrder = Array.from(list.querySelectorAll('.rt-cr-row')).map(el => el.dataset.key);
                },
            });

            // ── Enable/disable toggle ──
            wrap.querySelectorAll('.rt-cr-enable').forEach(el => {
                el.addEventListener('change', async (e) => {
                    const key = e.currentTarget.dataset.key;
                    const row = getSectionRowDescriptor(key, settings, baseSectionMap);
                    if (!row) return;
                    const checked = e.currentTarget.checked;

                    if (row.tag === LOCATION_MAPPING_SECTION_TAG) {
                        setLocationMappingEnabled(checked, settings);
                        refresh();
                        return;
                    }

                    if (row.kind === 'wizard' && row.gameSystemId) {
                        const gs = (settings.gameSystems || []).find(g => g.id === row.gameSystemId);
                        if (gs) {
                            await setGameSystemEnabled(gs, checked, deferOpts);
                            refresh();
                            return;
                        }
                    }

                    if (row.kind === 'base') {
                        if (row.tag === 'relationship_tracking') {
                            settings.npcRelationshipBars = checked;
                        } else {
                            if (!settings.syspromptModules) settings.syspromptModules = {};
                            settings.syspromptModules[row.tag] = checked;
                        }
                    } else {
                        const item = (settings.customSyspromptLibrary || []).find(p => p.id === row.libId);
                        if (item) setChatSetupItemEnabled(settings, 'syspromptSnippet', item, checked);
                    }
                    refresh();
                });
            });

            // ── Global / Chat-bound scope ──
            wrap.querySelectorAll('.rt-cr-scope').forEach(el => {
                el.addEventListener('change', (e) => {
                    const key = e.currentTarget.dataset.key;
                    const row = getSectionRowDescriptor(key, settings, baseSectionMap);
                    if (!row || !row.libId || row.scopeInherited) return;
                    const item = (settings.customSyspromptLibrary || []).find(p => p.id === row.libId);
                    if (!item) return;
                    setChatSetupItemScope(settings, 'syspromptSnippet', item, e.currentTarget.value);
                    refresh();
                });
            });

            // ── Base row: Unlock ──
            wrap.querySelectorAll('.rt-cr-unlock').forEach(el => {
                el.addEventListener('click', async (e) => {
                    await unlockBaseSection(e.currentTarget.dataset.tag, deferOpts);
                    refresh();
                });
            });

            // ── Unlocked row: Edit / Re-lock ──
            wrap.querySelectorAll('.rt-cr-edit-unlocked').forEach(el => {
                el.addEventListener('click', async (e) => {
                    await editUnlockedSection(e.currentTarget.dataset.tag, deferOpts);
                    refresh();
                });
            });
            wrap.querySelectorAll('.rt-cr-relock').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const tag = e.currentTarget.dataset.tag;
                    if (!confirm(`Re-lock <${tag}>? Your custom override will be deleted and the section restored to default.`)) return;
                    await relockBaseSection(tag, deferOpts);
                    refresh();
                });
            });

            // ── Wizard row: Edit / Delete (redirect to Game System Wizard logic) ──
            wrap.querySelectorAll('.rt-cr-edit-wizard').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const libId = e.currentTarget.dataset.libid;
                    const gs = (settings.gameSystems || []).find(g => g.syspromptLibraryId === libId);
                    if (!gs) { toastr['warning']('Could not find the linked Game System. Try Manage Game Systems instead.', 'System Prompt Control Room'); return; }
                    await openGameSystemWizard(gs);
                    refresh();
                });
            });
            wrap.querySelectorAll('.rt-cr-delete-wizard').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const libId = e.currentTarget.dataset.libid;
                    const gs = (settings.gameSystems || []).find(g => g.syspromptLibraryId === libId);
                    if (!gs) { toastr['warning']('Could not find the linked Game System. Try Manage Game Systems instead.', 'System Prompt Control Room'); return; }
                    const deleted = await deleteGameSystemWithConfirm(gs, deferOpts);
                    if (!deleted) return;
                    refresh();
                });
            });

            // ── Custom row: Edit / Delete ──
            wrap.querySelectorAll('.rt-cr-edit-custom').forEach(el => {
                el.addEventListener('click', async (e) => {
                    const libId = e.currentTarget.dataset.libid;
                    const item = (settings.customSyspromptLibrary || []).find(p => p.id === libId);
                    if (!item) return;
                    const result = await showSectionEditor({
                        mode: 'edit',
                        tag: item.tag,
                        description: item.description || '',
                        content: item.content,
                    });
                    if (!result) return;
                    item.tag = result.tag;
                    item.description = result.description;
                    item.content = result.content;
                    refresh();
                });
            });
            wrap.querySelectorAll('.rt-cr-delete-custom').forEach(el => {
                el.addEventListener('click', async (e) => {
                    if (!confirm('Delete this custom section permanently?')) return;
                    const libId = e.currentTarget.dataset.libid;
                    settings.customSyspromptLibrary = (settings.customSyspromptLibrary || []).filter(p => p.id !== libId);
                    removeChatSetupCatalogEntries(settings, { syspromptIds: [libId] });
                    if (settings.syspromptSectionOrder) {
                        settings.syspromptSectionOrder = settings.syspromptSectionOrder.filter(k => k !== `lib:${libId}`);
                    }
                    refresh();
                });
            });
        };
        bindEvents();

        const aiBtn = document.getElementById('rt_cr_btn_ai_add');
        if (aiBtn) aiBtn.addEventListener('click', async () => { await runAiSectionBuilder(deferOpts); refresh(); });

        const manualBtn = document.getElementById('rt_cr_btn_manual_add');
        if (manualBtn) manualBtn.addEventListener('click', async () => { await runManualSectionBuilder(deferOpts); refresh(); });

        const resetBtn = document.getElementById('rt_cr_btn_reset');
        if (resetBtn) resetBtn.addEventListener('click', async () => { await resetSyspromptLibrary(deferOpts); refresh(); });

        const cartridgesBtn = document.getElementById('rt_cr_btn_cartridges');
        if (cartridgesBtn) {
            cartridgesBtn.addEventListener('click', async () => {
                if (isDirty()) {
                    toastr['warning']('Save or Cancel your current changes before opening Game Cartridges.', 'System Prompt Control Room');
                    return;
                }
                await openManageGameCartridges();
                // A cartridge Load fully replaces settings outside this popup's normal
                // Save/Cancel deferral — re-baseline so Cancel doesn't revert it.
                initialSnapshot = snapshotControlRoomSettings(settings);
                refresh();
            });
        }
    }, 100);

    const result = await Popup.show.confirm('🎛️ System Prompt Control Room', html, {
        okButton: 'Save',
        cancelButton: 'Cancel',
        onClosing: async (popup) => {
            if (popup.result === POPUP_RESULT.AFFIRMATIVE) return true;
            if (!isDirty()) return true;
            return confirm('Discard unsaved changes to the system prompt sections?');
        },
        wide: true,
        large: true,
        allowVerticalScrolling: false,
    });

    if (result === POPUP_RESULT.AFFIRMATIVE) {
        const saved = await persistGameSystemFields(CONTROL_ROOM_FIELDS, 'System prompt');
        if (!saved) return;
        syncAllNarratorTogglesForUnlockState();
        refreshOrderList();
        refreshRenderedView();
        const narratorBlockEl = document.getElementById('rpg_narrator_config_block');
        if (narratorBlockEl) narratorBlockEl.style.display = settings.customSysprompt ? 'none' : '';
        await autoApplySysprompt(true);
        if (settings.customSysprompt) {
            toastr['success']('System prompt sections saved. Quick Prompt Main was left unchanged (Custom Sysprompt Mode).', 'System Prompt Control Room');
        } else {
            toastr['success']('System prompt sections saved.', 'System Prompt Control Room');
        }
        return;
    }

    restoreControlRoomSettings(settings, initialSnapshot);
    syncAllNarratorTogglesForUnlockState();
    const narratorBlockEl = document.getElementById('rpg_narrator_config_block');
    if (narratorBlockEl) narratorBlockEl.style.display = settings.customSysprompt ? 'none' : '';
}

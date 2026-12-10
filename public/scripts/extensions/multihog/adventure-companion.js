/**
 * adventure-companion.js — Multihog D&D Framework in-panel CHAT.
 * One Adventure Companion, with optional Tutorial Mode documentation injection.
 * Morphs the State Tracker body into a multi-turn chat with its own LLM connection.
 */
import { clampFloatingPanelToViewport, isMobileLayout, makeDraggable, makeResizableBL, makeResizableBR, resolveViewportClampedGeometry } from './ui-geometry.js';
import { getChatIdentity } from '../../chat-state-client.js';
import { getRequestHeaders } from '../../../script.js';
import { getPanelContentMode } from '../../multihog/panel-content-mode.js';
import { observeQueuedGeneration } from '../../chat-submission-service.js';
import { createCompanionSession } from '../../multihog/companion-session.js';
import { captureCompanionRequest } from '../../multihog/companion-request.js';
import { readStateComponent, commitGlobalValues, commitCampaignValues, refreshDatabaseCampaign } from './src/state/sqlite-state-store.js';

const MAX_TRANSCRIPT_MESSAGES = 100;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;

const SHELL_VERSION = '9';
const DETACHED_CHAT_KEY = 'rpg_tracker_adventure_companion_detached';
const DETACHED_CHAT_GEO_KEY = 'rpg_tracker_geometry_adventure_companion';
const CHAT_OPEN_KEY = 'rpg_tracker_adventure_companion_open';
const CHAT_COLLAPSED_KEY = 'rpg_tracker_adventure_companion_collapsed';
const COMPANION_HEADER_TITLE = 'Adventure Companion';

export { COMPANION_PERSONA, COMPANION_ACTION_TOOLS, parseCompanionFallbackActions,
    formatCompanionActionReceipt, formatPlayerTurnCommentary } from '../../multihog/companion-contract.js';

/**
 * @typedef {{ lookback: number, lookbackAll: boolean, history: Array<{role:'user'|'assistant', content:string}> }} ModePrefs
 * @typedef {{ tutorialMode: boolean, injectLore: boolean, injectMemo: boolean, injectMap: boolean, companion: ModePrefs }} ChatPrefs
 */

/** @returns {ModePrefs} */
function defaultCompanionPrefs() {
    return { lookback: 5, lookbackAll: false, history: [] };
}

/** @returns {ChatPrefs} */
function defaultPrefs() {
    return {
        tutorialMode: false,
        injectLore: false,
        injectMemo: false,
        injectMap: false,
        companion: defaultCompanionPrefs(),
    };
}

/**
 * @returns {ChatPrefs}
 */
function loadPrefs() {
    return defaultPrefs();
}


/** @param {ChatPrefs} prefs */
function savePrefs(prefs) {
    const preferences = {
        tutorialMode: !!prefs.tutorialMode, injectLore: !!prefs.injectLore,
        injectMemo: !!prefs.injectMemo, injectMap: !!prefs.injectMap,
        lookback: prefs.companion.lookback, lookbackAll: !!prefs.companion.lookbackAll,
    };
    const global = readStateComponent('global-config', { fields: [] });
    const write = commitGlobalValues({ adventureCompanionPreferences: preferences }, { expectedRevision: global.revision });
    void write.then(() => syncCompanionSettingsDrawerUi(prefs), error => {
        const activeChatId = resolveActiveChatId();
        if (activeChatId) loadCompanionForChat(activeChatId);
        else loadCompanionPreferences();
        syncChromeFromPrefs();
        console.error('[CHAT] SQLite save failed', error);
        toastr.error('Companion preferences were not saved.', 'CHAT');
    });
    return write;
}

/**
 * @returns {string|null}
 */
function resolveActiveChatId() {
    const identity = getChatIdentity();
    return identity.state === 'loaded' ? identity.chatId : null;
}

function isTemporaryUnloaded() {
    const identity = getChatIdentity();
    return identity.state === 'unloaded' && !identity.chatId;
}

function transcriptByteLength(history) {
    return new TextEncoder().encode(JSON.stringify(history)).byteLength;
}

/**
 * @param {unknown} history
 * @returns {Array<{role:'user'|'assistant', content:string}>}
 */
function normalizeEditableHistory(history) {
    const result = (Array.isArray(history) ? history : [])
        .filter(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .slice(-MAX_TRANSCRIPT_MESSAGES)
        .map(message => ({ ...message, role: message.role, content: message.content }));
    while (result.length && transcriptByteLength(result) > MAX_TRANSCRIPT_BYTES) result.shift();
    return result;
}

/**
 * @returns {Record<string, any>}
 */
function boundTranscript(history) {
    const result = (Array.isArray(history) ? history : [])
        .filter(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .slice(-MAX_TRANSCRIPT_MESSAGES).map(message => ({ role: message.role, content: message.content }));
    while (result.length && transcriptByteLength(result) > MAX_TRANSCRIPT_BYTES) result.shift();
    return result;
}

/**
 * @param {ModePrefs} companion
 * @returns {{ lookback: number, lookbackAll: boolean, history: Array<{role:string, content:string}> }}
 */
function snapshotCompanion(companion) {
    return {
        lookback: companion?.lookback ?? 5,
        lookbackAll: !!companion?.lookbackAll,
        history: boundTranscript(companion?.history),
    };
}

/** Keep global lookback prefs; only the conversation history is campaign-owned. */
function companionWithPreservedLookback(history) {
    return {
        lookback: _prefs.companion?.lookback ?? 5,
        lookbackAll: !!_prefs.companion?.lookbackAll,
        history: boundTranscript(history),
    };
}

/**
 * Snapshot of Adventure Companion state for the active SQLite campaign.
 */
export function getAdventureCompanionSnapshot() {
    return snapshotCompanion(_prefs.companion);
}


function loadCompanionPreferences() {
    const preferences = readStateComponent('global-config', { fields: ['adventureCompanionPreferences'] }).value.adventureCompanionPreferences || {};
    Object.assign(_prefs, {
        tutorialMode: !!preferences.tutorialMode, injectLore: !!preferences.injectLore,
        injectMemo: !!preferences.injectMemo, injectMap: !!preferences.injectMap,
    });
    _prefs.companion.lookback = Math.max(0, Math.min(100, Number(preferences.lookback ?? 5) || 0));
    _prefs.companion.lookbackAll = !!preferences.lookbackAll;
}

/** Read acknowledged transcript and global preferences. No navigation flush exists. */
function loadCompanionForChat(chatId) {
    loadCompanionPreferences();
    recordedTempUsers.clear();
    recordedTempReplies.clear();
    const component = chatId ? readStateComponent('companion', { chatId, fields: ['adventureCompanion'] }) : null;
    _companionRevision = component ? component.revision : null;
    const transcript = component?.value?.adventureCompanion || null;
    _prefs.companion = companionWithPreservedLookback(transcript?.history || []);
    if (_editState && (_editState.chatId !== (chatId || null) || _editState.revision !== _companionRevision)) {
        _editState = null;
    }
}

/**
 * Load Adventure Companion for the arriving chat and refresh CHAT UI if open.
 * @param {string|null|undefined} chatId
 */
export function loadAdventureCompanionForChat(chatId) {
    companionSession?.detach();
    _editState = null;
    setBusy(false);
    loadCompanionForChat(chatId || null);
    if (_chatOpen) {
        syncChromeFromPrefs();
        renderTranscript();
        void session().open();
    }
}

/** @type {ChatPrefs} */
let _prefs = loadPrefs();
/** @type {number|null} */
let _companionRevision = null;
let _mutatingTranscript = false;
/** @type {{ chatId: string|null, index: number, revision: number|null, role: 'user'|'assistant', originalContent: string, draft: string }|null} */
let _editState = null;
const recordedTempUsers = new Set();
const recordedTempReplies = new Set();
// Hydrate the active campaign transcript. Safe if settings are not ready yet.
try {
    loadCompanionForChat(resolveActiveChatId());
} catch (_) { /* boot may not have settings yet */ }


/** Panel morph open (CHAT view showing) */
let _chatOpen = false;
let _busy = false;
/** @type {HTMLElement|null} */
let _panel = null;
/** @type {HTMLElement|null} */
let _detachedChatPanel = null;
/** @type {(() => void)|null} */
let _destroyChatDraggable = null;
let _chatResizeBound = false;
let _mobileForcedDetach = false;


/** @returns {{tutorialMode:boolean, injectLore:boolean, injectMemo:boolean, injectMap:boolean, lookback:number, lookbackAll:boolean}} */
export function getAdventureCompanionPreferences() {
    return {
        tutorialMode: !!_prefs.tutorialMode,
        injectLore: !!_prefs.injectLore,
        injectMemo: !!_prefs.injectMemo,
        injectMap: !!_prefs.injectMap,
        lookback: _prefs.companion.lookback,
        lookbackAll: !!_prefs.companion.lookbackAll,
    };
}

/**
 * Update the global Companion preferences shared by its in-chat gear menu and
 * the main extension settings drawer.
 *
 * @param {Partial<ReturnType<typeof getAdventureCompanionPreferences>>} patch
 */
export function updateAdventureCompanionPreferences(patch = {}) {
    if (typeof patch.tutorialMode === 'boolean') _prefs.tutorialMode = patch.tutorialMode;
    if (typeof patch.injectLore === 'boolean') _prefs.injectLore = patch.injectLore;
    if (typeof patch.injectMemo === 'boolean') _prefs.injectMemo = patch.injectMemo;
    if (typeof patch.injectMap === 'boolean') _prefs.injectMap = patch.injectMap;
    if (typeof patch.lookbackAll === 'boolean') _prefs.companion.lookbackAll = patch.lookbackAll;
    if (patch.lookback !== undefined) {
        let lookback = parseInt(String(patch.lookback), 10);
        if (!Number.isFinite(lookback) || lookback < 0) lookback = 0;
        _prefs.companion.lookback = Math.min(100, lookback);
    }
    const write = savePrefs(_prefs);
    void write.then(() => {
        syncChromeFromPrefs();
    }, () => {});
    return write;
}

/** @param {ChatPrefs} [prefs] */
function syncCompanionSettingsDrawerUi(prefs = _prefs) {
    if (typeof document === 'undefined' || !prefs) return;
    const tutorial = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_tutorial_mode'));
    const lore = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_inject_lore'));
    const memo = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_inject_memo'));
    const map = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_inject_map'));
    const lookback = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_lookback'));
    const lookbackAll = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_lookback_all'));
    if (tutorial) tutorial.checked = !!prefs.tutorialMode;
    if (lore) lore.checked = !!prefs.injectLore;
    if (memo) memo.checked = !!prefs.injectMemo;
    if (map) map.checked = !!prefs.injectMap;
    if (lookbackAll) lookbackAll.checked = !!prefs.companion.lookbackAll;
    if (lookback) {
        lookback.value = String(prefs.companion.lookback);
        lookback.disabled = !!prefs.companion.lookbackAll;
    }
}

/** Bind the Adventure Companion preference mirror in the extension settings drawer. */
export function bindAdventureCompanionSettingsDrawer() {
    if (typeof document === 'undefined') return;
    const bindCheckbox = (id, key) => {
        const input = /** @type {HTMLInputElement|null} */ (document.getElementById(id));
        if (!input || input.dataset.rtCompanionSettingsBound) return;
        input.dataset.rtCompanionSettingsBound = '1';
        input.addEventListener('change', () => updateAdventureCompanionPreferences({ [key]: input.checked }));
    };
    bindCheckbox('rpg_adventure_companion_tutorial_mode', 'tutorialMode');
    bindCheckbox('rpg_adventure_companion_inject_lore', 'injectLore');
    bindCheckbox('rpg_adventure_companion_inject_memo', 'injectMemo');
    bindCheckbox('rpg_adventure_companion_inject_map', 'injectMap');
    bindCheckbox('rpg_adventure_companion_lookback_all', 'lookbackAll');

    const lookback = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_adventure_companion_lookback'));
    if (lookback && !lookback.dataset.rtCompanionSettingsBound) {
        lookback.dataset.rtCompanionSettingsBound = '1';
        const commit = () => updateAdventureCompanionPreferences({ lookback: lookback.value });
        lookback.addEventListener('change', commit);
        lookback.addEventListener('blur', commit);
    }
    syncCompanionSettingsDrawerUi();
}

function chatUiRoot() {
    return _detachedChatPanel || _panel;
}

function isAdventureCompanionDetached() {
    return localStorage.getItem(DETACHED_CHAT_KEY) === 'true';
}

function activeModePrefs() {
    return _prefs.companion;
}

function botLabel() {
    return 'Adventure Companion';
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeHtml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** @type {import('showdown').Converter|null} */
let _mdConverter = null;

/**
 * @param {string} text
 * @returns {string}
 */
function formatBotHtmlFallback(text) {
    const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inList = false;
    const closeList = () => {
        if (inList) {
            out.push('</ul>');
            inList = false;
        }
    };
    const inline = (s) => {
        let t = escapeHtml(s);
        t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
        t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        t = t.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
        return t;
    };
    for (const raw of lines) {
        const line = raw.trimEnd();
        const heading = line.match(/^(#{1,4})\s+(.+)$/);
        if (heading) {
            closeList();
            const level = heading[1].length;
            out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
            continue;
        }
        const bullet = line.match(/^\s*[-*]\s+(.+)$/);
        if (bullet) {
            if (!inList) {
                out.push('<ul>');
                inList = true;
            }
            out.push(`<li>${inline(bullet[1])}</li>`);
            continue;
        }
        if (!line.trim()) {
            closeList();
            continue;
        }
        closeList();
        out.push(`<p>${inline(line.trim())}</p>`);
    }
    closeList();
    return out.join('') || '<p></p>';
}

/**
 * @param {string} text
 * @returns {string}
 */
function formatBotHtml(text) {
    const showdownLib = globalThis.showdown;
    if (showdownLib?.Converter) {
        if (!_mdConverter) {
            _mdConverter = new showdownLib.Converter({
                tables: true,
                strikethrough: true,
                simpleLineBreaks: true,
                disableForced4SpacesIndentedSublists: true,
                literalMidWordUnderscores: true,
            });
        }
        let html = _mdConverter.makeHtml(String(text ?? ''));
        const purify = globalThis.DOMPurify;
        if (purify?.sanitize) {
            html = purify.sanitize(html, { USE_PROFILES: { html: true } });
        }
        return html;
    }
    return formatBotHtmlFallback(text);
}


/** @returns {boolean} whether the CHAT panel morph is open */
export function isAdventureCompanionOpen() {
    return _chatOpen;
}

/** @returns {boolean} whether framework documentation is attached to requests */
export function isTutorialModeEnabled() {
    return !!_prefs.tutorialMode;
}

function syncModeToggleUi() {
    if (!_panel) return;
    const root = chatUiRoot();
    const tutorialToggle = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-chat-tutorial-mode'));
    if (tutorialToggle) tutorialToggle.checked = !!_prefs.tutorialMode;
    if (!_detachedChatPanel) syncPanelModeTabsForChat();

    const input = root?.querySelector('#rt-tutorial-input');
    if (input instanceof HTMLTextAreaElement) {
        input.placeholder = 'Ask, brainstorm, or request an action… (Enter to send)';
    }
}

/** Present CHAT as a non-interactive Adventure Companion header. */
function syncPanelModeTabsForChat() {
    if (!_panel || !_chatOpen) return;
    const trackerTab = _panel.querySelector('#rt-panel-mode-tracker');
    const agentTab = _panel.querySelector('#rt-panel-mode-agent');
    const companionHeader = _panel.querySelector('#rt-adventure-companion-header');
    if (companionHeader instanceof HTMLElement) {
        companionHeader.style.display = 'flex';
        companionHeader.setAttribute('aria-hidden', 'false');
    }
    if (trackerTab instanceof HTMLElement) {
        trackerTab.style.display = 'none';
        trackerTab.setAttribute('aria-hidden', 'true');
    }
    if (agentTab instanceof HTMLElement) {
        agentTab.style.display = 'none';
        agentTab.classList.remove('rt-agent-view-mode-btn-active');
        agentTab.setAttribute('aria-selected', 'false');
    }
}

/** Restore the normal State Tracker / Lorebook Agent tabs after leaving CHAT. */
function restorePanelModeTabs({ preserveActive = false } = {}) {
    if (!_panel) return;
    const trackerTab = _panel.querySelector('#rt-panel-mode-tracker');
    const agentTab = _panel.querySelector('#rt-panel-mode-agent');
    const companionHeader = _panel.querySelector('#rt-adventure-companion-header');
    const agentActive = preserveActive && _panel.classList.contains('rt-panel-mode-agent');
    if (companionHeader instanceof HTMLElement) {
        companionHeader.style.display = 'none';
        companionHeader.setAttribute('aria-hidden', 'true');
    }
    if (trackerTab instanceof HTMLElement) {
        trackerTab.textContent = 'State Tracker';
        trackerTab.style.display = '';
        trackerTab.setAttribute('aria-hidden', 'false');
        trackerTab.classList.toggle('rt-agent-view-mode-btn-active', !agentActive);
        trackerTab.setAttribute('aria-selected', String(!agentActive));
    }
    if (agentTab instanceof HTMLElement) {
        agentTab.textContent = 'Lorebook Agent';
        agentTab.style.display = localStorage.getItem('rpg_tracker_agent_detached') === 'true' ? 'none' : '';
        agentTab.classList.toggle('rt-agent-view-mode-btn-active', agentActive);
        agentTab.setAttribute('aria-selected', String(agentActive));
    }
}

function syncLookbackUi() {
    if (!_panel) return;
    const mp = activeModePrefs();
    const root = chatUiRoot();
    const lookbackInp = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-tutorial-lookback'));
    const allChk = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-tutorial-lookback-all'));
    if (allChk) allChk.checked = !!mp.lookbackAll;
    if (lookbackInp) {
        lookbackInp.value = String(mp.lookback);
        lookbackInp.disabled = !!mp.lookbackAll || _busy;
        lookbackInp.classList.toggle('rt-tutorial-lookback-disabled', !!mp.lookbackAll);
    }
}

function syncGearUi() {
    if (!_panel) return;
    const root = chatUiRoot();
    const lore = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-chat-inject-lore'));
    const memo = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-chat-inject-memo'));
    const map = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-chat-inject-map'));
    const tutorial = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-chat-tutorial-mode'));
    if (lore) lore.checked = !!_prefs.injectLore;
    if (memo) memo.checked = !!_prefs.injectMemo;
    if (map) map.checked = !!_prefs.injectMap;
    if (tutorial) tutorial.checked = !!_prefs.tutorialMode;
}

function syncChromeFromPrefs() {
    syncModeToggleUi();
    syncLookbackUi();
    syncGearUi();
}

/**
 * @param {HTMLElement} panel
 */
function ensureChatShell(panel) {
    const host = panel.querySelector('#rt-tutorial-view');
    if (!(host instanceof HTMLElement)) return null;
    if (host.dataset.rtTutorialReady === SHELL_VERSION) return host;

    const mp = activeModePrefs();
    host.innerHTML = `
        <div class="rt-tutorial-header">
            <button type="button" class="rpg-tracker-nav-btn rt-tutorial-back" id="rt-tutorial-back" title="Back to State Tracker">← Back</button>
            <button type="button" class="rpg-tracker-icon-btn rt-chat-detach-btn" id="rt-chat-detach-btn" title="Detach Adventure Companion" aria-label="Detach Adventure Companion">⧉</button>
            <div class="rt-chat-tutorial-mode-wrap">
                <label class="rt-chat-tutorial-mode-toggle" title="Attach the Multihog guide to every Adventure Companion request">
                    <input type="checkbox" id="rt-chat-tutorial-mode" ${_prefs.tutorialMode ? 'checked' : ''}>
                    <span>TUTORIAL MODE</span>
                </label>
                <button type="button" class="rt-chat-tutorial-info-btn" id="rt-chat-tutorial-info-btn" aria-label="About Tutorial Mode" aria-haspopup="dialog" aria-expanded="false">?</button>
                <div class="rt-chat-tutorial-info" id="rt-chat-tutorial-info" role="dialog" aria-label="About Tutorial Mode" style="display:none;">
                    <strong>TUTORIAL MODE</strong>
                    <span>Injects the Multihog documentation Markdown file into every Adventure Companion request. It is great while learning the system, but veterans can leave it off to avoid a few thousand extra input tokens. That added cost is usually negligible with inexpensive models such as Gemini Flash-Lite/Flash, Deepseek V4 Flash 0731, or GPT-5.6 Luna.</span>
                </div>
            </div>
            <div class="rt-chat-gear-wrap">
                <button type="button" class="rpg-tracker-icon-btn rt-chat-gear-btn" id="rt-chat-gear-btn" title="CHAT options" aria-haspopup="true" aria-expanded="false"><i class="fa-solid fa-gear"></i></button>
                <div class="rt-chat-gear-menu" id="rt-chat-gear-menu" style="display:none;" role="menu">
                    <div class="rt-chat-gear-section">
                        <span class="rt-chat-gear-section-label">Story lookback</span>
                        <div class="rt-tutorial-lookback" title="Include SillyTavern chat messages as story context.">
                            <input type="text" inputmode="numeric" pattern="[0-9]*" id="rt-tutorial-lookback" value="${mp.lookback}" min="0" max="100" aria-label="Story lookback message count">
                            <span class="rt-tutorial-lookback-unit">msgs</span>
                            <label class="rt-tutorial-lookback-all" title="Include the entire chat history">
                                <input type="checkbox" id="rt-tutorial-lookback-all" ${mp.lookbackAll ? 'checked' : ''}>
                                <span>all</span>
                            </label>
                        </div>
                    </div>
                    <label class="rt-chat-gear-item" role="menuitemcheckbox">
                        <input type="checkbox" id="rt-chat-inject-lore" ${_prefs.injectLore ? 'checked' : ''}>
                        <span>Inject Lorebook Agent lore</span>
                    </label>
                    <label class="rt-chat-gear-item" role="menuitemcheckbox">
                        <input type="checkbox" id="rt-chat-inject-memo" ${_prefs.injectMemo ? 'checked' : ''}>
                        <span>Inject State Tracker</span>
                    </label>
                    <label class="rt-chat-gear-item" role="menuitemcheckbox" title="Attach the player-facing current site map (Visuals/Map knowledge).">
                        <input type="checkbox" id="rt-chat-inject-map" ${_prefs.injectMap ? 'checked' : ''}>
                        <span>Inject current site map</span>
                    </label>
                </div>
            </div>
            <button type="button" class="rpg-tracker-nav-btn rt-tutorial-clear" id="rt-tutorial-clear" title="Clear the Adventure Companion conversation">Clear</button>
        </div>
        <div class="rt-tutorial-messages" id="rt-tutorial-messages" role="log" aria-live="polite">
            <div class="rt-tutorial-transcript" id="rt-tutorial-transcript"></div>
            <div class="companion-thinking-indicator hidden" id="companion-thinking-container" role="status" aria-live="polite">
                <div class="companion-thinking-dots" aria-hidden="true">
                    <span class="dot"></span>
                    <span class="dot"></span>
                    <span class="dot"></span>
                </div>
                <span class="companion-thinking-text">Adventure Companion is thinking...</span>
                <button type="button" class="companion-cancel-btn" id="companion-cancel-btn" title="Cancel generation">
                    <svg class="cancel-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                    </svg>
                    <span>Cancel</span>
                </button>
            </div>
            <div class="companion-thinking-indicator is-error hidden" id="companion-error-container" role="alert"></div>
        </div>
        <div class="rt-tutorial-composer">
            <textarea class="rt-tutorial-input" id="rt-tutorial-input" rows="2" placeholder=""></textarea>
            <button type="button" class="rpg-tracker-prompt-send rt-tutorial-send" id="rt-tutorial-send" title="Send">▶</button>
        </div>
    `;
    host.dataset.rtTutorialReady = SHELL_VERSION;
    syncChromeFromPrefs();
    return host;
}

function getMessageEl() {
    return chatUiRoot()?.querySelector('#rt-tutorial-messages') || null;
}

function welcomeHtml() {
    const temporaryNote = resolveActiveChatId()
        ? ''
        : '<p class="rt-tutorial-temp-note"><em>Temporary mode: no active chat is loaded, so this conversation is not saved and clears when you open or leave a chat.</em></p>';
    return `
        <div class="rt-tutorial-msg rt-tutorial-msg-bot rt-tutorial-welcome">
            <div class="rt-tutorial-msg-label">Adventure Companion</div>
            <div class="rt-tutorial-msg-body">Ask me about Multihog, brainstorm or discuss your adventure, or ask me to do one of four things: update the State Tracker, update the Lorebook Agent, update the active site map (Map Updater), or take your next turn (chat message / CYOA)—no special command wording required. I can't operate Multihog UI menus myself. Enable Tutorial Mode when you want the framework guide attached to every request.${temporaryNote}</div>
        </div>`;
}

function autoSizeEditTextarea(textarea) {
    if (!textarea || typeof textarea.style !== 'object') return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight || 0, 64), 280)}px`;
}

function renderTranscript({ preserveScroll = false } = {}) {
    const box = getMessageEl();
    if (!box) return;
    const target = box.querySelector('#rt-tutorial-transcript') || box;
    const prevScrollTop = box.scrollTop;
    const history = activeModePrefs().history;
    const activeChatId = resolveActiveChatId();
    if (_editState && (_editState.chatId !== activeChatId || _editState.index < 0 || _editState.index >= history.length)) {
        _editState = null;
    }
    if (history.length === 0) {
        _editState = null;
        target.innerHTML = welcomeHtml();
        syncTranscriptControlStates();
        return;
    }
    const label = botLabel();
    const locked = _busy || _mutatingTranscript;
    const disabledAttr = locked ? ' disabled' : '';
    target.innerHTML = history.map((m, index) => {
        const isUser = m.role === 'user';
        const cls = isUser ? 'rt-tutorial-msg-user' : 'rt-tutorial-msg-bot';
        const who = isUser ? 'You' : label;
        const isEditing = _editState?.index === index;
        const header = `
            <div class="rt-tutorial-msg-header">
                <div class="rt-tutorial-msg-label">${escapeHtml(who)}</div>
                ${isEditing ? '' : `<div class="rt-tutorial-msg-actions">
                    <button type="button" class="rt-tutorial-msg-action-btn" data-rt-msg-action="edit" data-msg-index="${index}" title="Edit message" aria-label="Edit ${escapeHtml(who)} message"${disabledAttr}><i class="fa-solid fa-pen" aria-hidden="true"></i></button>
                    <button type="button" class="rt-tutorial-msg-action-btn rt-tutorial-msg-action-delete" data-rt-msg-action="delete" data-msg-index="${index}" title="Delete message" aria-label="Delete ${escapeHtml(who)} message"${disabledAttr}><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
                </div>`}
            </div>`;
        if (isEditing) {
            const saveDisabled = locked || !String(_editState.draft ?? '').trim() ? ' disabled' : '';
            return `<div class="rt-tutorial-msg ${cls} rt-tutorial-msg-editing" data-msg-index="${index}">${header}<div class="rt-tutorial-msg-editor"><textarea class="rt-tutorial-msg-edit-input" rows="3" aria-label="Edit ${escapeHtml(who)} message"${disabledAttr}>${escapeHtml(_editState.draft)}</textarea><div class="rt-tutorial-msg-edit-controls"><button type="button" class="rpg-tracker-nav-btn rt-tutorial-msg-edit-cancel" data-rt-msg-action="cancel-edit" title="Cancel (Esc)"${disabledAttr}>Cancel</button><button type="button" class="rpg-tracker-nav-btn rt-tutorial-msg-edit-save" data-rt-msg-action="save-edit" title="Save (Ctrl+Enter)"${saveDisabled}>Save</button></div></div></div>`;
        }
        const body = isUser ? escapeHtml(m.content).replace(/\n/g, '<br>') : formatBotHtml(m.content);
        return `<div class="rt-tutorial-msg ${cls}" data-msg-index="${index}">${header}<div class="rt-tutorial-msg-body">${body}</div></div>`;
    }).join('');
    box.scrollTop = preserveScroll ? prevScrollTop : box.scrollHeight;
    if (_editState) {
        const textarea = box.querySelector('.rt-tutorial-msg-edit-input');
        if (textarea) {
            autoSizeEditTextarea(textarea);
            textarea.focus?.();
            const len = typeof textarea.value === 'string' ? textarea.value.length : String(_editState.draft ?? '').length;
            textarea.setSelectionRange?.(len, len);
        }
    }
    syncTranscriptControlStates();
}

/** Mobile keyboards obscure most of the CHAT panel, so only autofocus on desktop. */
function shouldAutoFocusChatInput() {
    return !(typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(max-width: 600px) and (hover: none) and (pointer: coarse)').matches);
}

function syncTranscriptControlStates() {
    const root = chatUiRoot();
    if (!root) return;
    const locked = _busy || _mutatingTranscript;
    const send = root.querySelector('#rt-tutorial-send');
    const input = root.querySelector('#rt-tutorial-input');
    const clearBtn = root.querySelector('#rt-tutorial-clear');
    if (send && 'disabled' in send) {
        send.disabled = locked;
        send.textContent = _busy ? '…' : '▶';
    }
    if (input && 'disabled' in input) input.disabled = locked;
    if (clearBtn && 'disabled' in clearBtn) clearBtn.disabled = locked;

    const messagesBox = root.querySelector('#rt-tutorial-messages');
    messagesBox?.querySelectorAll?.('.rt-tutorial-msg-action-btn')?.forEach((btn) => {
        if ('disabled' in btn) btn.disabled = locked;
    });
    const editor = messagesBox?.querySelector?.('.rt-tutorial-msg-editor');
    if (editor) {
        const editInput = editor.querySelector('.rt-tutorial-msg-edit-input');
        const cancelBtn = editor.querySelector('.rt-tutorial-msg-edit-cancel');
        const saveBtn = editor.querySelector('.rt-tutorial-msg-edit-save');
        if (editInput && 'disabled' in editInput) editInput.disabled = locked;
        if (cancelBtn && 'disabled' in cancelBtn) cancelBtn.disabled = locked;
        if (saveBtn && 'disabled' in saveBtn) {
            const draft = typeof editInput?.value === 'string' ? editInput.value : String(_editState?.draft ?? '');
            saveBtn.disabled = locked || !draft.trim();
        }
    }
}

function setBusy(busy) {
    _busy = busy;
    if (busy && _editState) {
        _editState = null;
        renderTranscript({ preserveScroll: true });
    }
    const root = chatUiRoot();
    if (!root) return;
    if (!busy) {
        root.querySelector('#companion-thinking-container')?.classList?.add('hidden');
        root.querySelector('#companion-error-container')?.classList?.add('hidden');
    }
    const input = root?.querySelector('#rt-tutorial-input');
    syncTranscriptControlStates();
    syncLookbackUi();
    const modeBtns = _panel?.querySelectorAll('#rt-panel-mode-tracker, #rt-panel-mode-agent');
    modeBtns?.forEach((btn) => {
        if (btn instanceof HTMLButtonElement) btn.disabled = _detachedChatPanel ? false : busy;
    });
    // Re-focus after re-enable: disabling the textarea drops the caret.
    if (!busy && !_mutatingTranscript && !_editState && _chatOpen && input instanceof HTMLTextAreaElement && shouldAutoFocusChatInput()) {
        requestAnimationFrame(() => {
            if (!_busy && !_mutatingTranscript && !_editState && _chatOpen) input.focus();
        });
    }
}

/**
 * @param {boolean} on
 */
function syncChatButton(on) {
    if (!_panel) return;
    const btn = _panel.querySelector('#rpg-tracker-help-btn');
    if (!(btn instanceof HTMLElement)) return;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Exit CHAT' : 'CHAT';
    btn.textContent = 'CHAT';
    if (!on) btn.blur();
}

/**
 * @param {boolean} on
 */
function applyMorph(on) {
    if (!_panel) return;
    const memo = _panel.querySelector('#rpg-tracker-memo');
    const render = _panel.querySelector('#rpg-tracker-render');
    const tutorial = chatUiRoot()?.querySelector('#rt-tutorial-view');
    const delta = _panel.querySelector('#rpg-tracker-delta');
    const promptBar = _panel.querySelector('#rpg-tracker-prompt-bar');
    const trackerPane = _panel.querySelector('#rt-panel-tracker-pane');
    const agentPane = _panel.querySelector('#rt-panel-agent-pane');
    const trackerHeader = _panel.querySelector('#rt-header-face-tracker');
    const agentHeader = _panel.querySelector('#rt-header-face-agent');
    const hideWhileChatIsDocked = (element) => {
        if (!(element instanceof HTMLElement)) return;
        if (!Object.hasOwn(element.dataset, 'rtChatPreviousDisplay')) {
            element.dataset.rtChatPreviousDisplay = element.style.display;
        }
        element.style.display = 'none';
    };
    const restoreAfterDockedChat = (element) => {
        if (!(element instanceof HTMLElement)) return;
        if (Object.hasOwn(element.dataset, 'rtChatPreviousDisplay')) {
            element.style.display = element.dataset.rtChatPreviousDisplay || '';
            delete element.dataset.rtChatPreviousDisplay;
        }
    };

    if (on) {
        if (_detachedChatPanel) {
            if (tutorial instanceof HTMLElement) tutorial.style.display = 'flex';
            syncChatButton(true);
            return;
        }
        _panel.classList.remove('rt-panel-mode-agent');
        if (trackerPane instanceof HTMLElement) trackerPane.style.display = 'flex';
        if (agentPane instanceof HTMLElement) agentPane.style.display = 'none';
        if (trackerHeader instanceof HTMLElement) {
            trackerHeader.classList.add('rt-header-face-active');
            trackerHeader.classList.remove('rt-header-face-inactive');
            trackerHeader.style.display = 'flex';
        }
        if (agentHeader instanceof HTMLElement && agentHeader.closest('#rpg-tracker-header')) {
            agentHeader.classList.remove('rt-header-face-active');
            agentHeader.classList.add('rt-header-face-inactive');
            agentHeader.style.display = 'flex';
        }
        if (memo instanceof HTMLElement) memo.style.display = 'none';
        if (render instanceof HTMLElement) render.style.display = 'none';
        hideWhileChatIsDocked(delta);
        hideWhileChatIsDocked(promptBar);
        if (tutorial instanceof HTMLElement) tutorial.style.display = 'flex';
        trackerPane?.classList.add('rt-tutorial-mode');
        _panel.classList.add('rt-tutorial-active');
        syncChatButton(true);
        syncPanelModeTabsForChat();
    } else {
        if (tutorial instanceof HTMLElement) tutorial.style.display = 'none';
        trackerPane?.classList.remove('rt-tutorial-mode');
        _panel.classList.remove('rt-tutorial-active');
        syncChatButton(false);
        restorePanelModeTabs();
        closeGearMenu();
        closeTutorialInfo();
        restoreAfterDockedChat(delta);
        restoreAfterDockedChat(promptBar);
        const wantRender = localStorage.getItem('rpg_tracker_rendered_view_active') !== 'false';
        if (memo instanceof HTMLElement) memo.style.display = wantRender ? 'none' : '';
        if (render instanceof HTMLElement) render.style.display = wantRender ? 'block' : 'none';
    }
}

/**
 * Reassert CHAT's ownership of the main panel after the Lorebook Agent moves
 * between integrated and detached containers.
 */
export function refreshAdventureCompanionLayout() {
    if (!_chatOpen) return;
    if (!_panel) {
        _panel = /** @type {HTMLElement|null} */ (document.getElementById('rpg-tracker-panel'));
    }
    if (!_panel) return;
    applyMorph(true);
    // A floating CHAT no longer owns the main panel's mode switch. Reassert
    // the normal State Tracker / Lorebook Agent tabs after agent reattachment.
    if (_detachedChatPanel) restorePanelModeTabs({ preserveActive: true });
    syncChromeFromPrefs();
}

function closeGearMenu() {
    const root = chatUiRoot();
    const menu = root?.querySelector('#rt-chat-gear-menu');
    const gearBtn = root?.querySelector('#rt-chat-gear-btn');
    if (menu instanceof HTMLElement) menu.style.display = 'none';
    if (gearBtn instanceof HTMLElement) gearBtn.setAttribute('aria-expanded', 'false');
}

function closeTutorialInfo() {
    const root = chatUiRoot();
    const info = root?.querySelector('#rt-chat-tutorial-info');
    const infoBtn = root?.querySelector('#rt-chat-tutorial-info-btn');
    if (info instanceof HTMLElement) info.style.display = 'none';
    if (infoBtn instanceof HTMLElement) infoBtn.setAttribute('aria-expanded', 'false');
}

function updateChatDetachButton() {
    const button = chatUiRoot()?.querySelector('#rt-chat-detach-btn');
    if (!(button instanceof HTMLElement)) return;
    const detached = !!_detachedChatPanel;
    button.textContent = detached ? '↓' : '⧉';
    button.title = detached ? 'Re-attach Adventure Companion' : 'Detach Adventure Companion';
    button.setAttribute('aria-label', button.title);
}

function isDetachedChatCollapsed() {
    return localStorage.getItem(CHAT_COLLAPSED_KEY) === 'true';
}

function syncDetachedChatCollapseUi() {
    if (!_detachedChatPanel) return;
    const collapsed = isDetachedChatCollapsed();
    _detachedChatPanel.classList.toggle('rt-panel-collapsed', collapsed);
    const button = _detachedChatPanel.querySelector('#rt-chat-collapse-btn');
    const icon = button?.querySelector('i');
    if (icon instanceof HTMLElement) {
        icon.className = `fa-solid ${collapsed ? 'fa-chevron-down' : 'fa-chevron-up'}`;
    }
    if (button instanceof HTMLElement) {
        const label = collapsed ? 'Expand Adventure Companion' : 'Collapse Adventure Companion';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-expanded', String(!collapsed));
    }
}

function toggleDetachedChatCollapse() {
    if (!_detachedChatPanel) return;
    const collapsed = !isDetachedChatCollapsed();
    localStorage.setItem(CHAT_COLLAPSED_KEY, String(collapsed));
    syncDetachedChatCollapseUi();
    if (!collapsed) applyDetachedChatGeometry();
}

/**
 * The mobile Companion float fully owns the tracker surface. Keep the tracker
 * underneath hidden so collapsing CHAT reveals the SillyTavern page, not a
 * mismatched State Tracker body beneath the still-visible Companion header.
 */
function syncMobileDetachedMainPanelVisibility() {
    if (!_panel) return;
    _panel.classList.toggle('rt-chat-mobile-detached-owner', !!_detachedChatPanel && isMobileLayout());
}

function applyDetachedChatGeometry() {
    if (!_detachedChatPanel) return;
    syncMobileDetachedMainPanelVisibility();
    if (isMobileLayout()) {
        _detachedChatPanel.style.top = '44px';
        _detachedChatPanel.style.left = '3vw';
        _detachedChatPanel.style.right = 'auto';
        _detachedChatPanel.style.width = '94vw';
        _detachedChatPanel.style.height = 'calc(100dvh - 52px - env(safe-area-inset-bottom, 0px))';
        _detachedChatPanel.style.maxHeight = 'calc(100dvh - 52px - env(safe-area-inset-bottom, 0px))';
        return;
    }

    let saved = null;
    try {
        const raw = localStorage.getItem(DETACHED_CHAT_GEO_KEY);
        saved = raw ? JSON.parse(raw) : null;
    } catch (_) { /* use defaults */ }
    const mainRect = _panel?.getBoundingClientRect();
    const defaultLeft = mainRect
        ? (mainRect.left >= 390 ? mainRect.left - 370 : mainRect.right + 12)
        : 100;
    const geo = resolveViewportClampedGeometry(saved, {
        defaultLeft,
        defaultTop: mainRect?.top ?? 100,
        defaultWidth: 360,
        defaultHeight: 520,
    });
    _detachedChatPanel.style.left = `${geo.left}px`;
    _detachedChatPanel.style.top = `${geo.top}px`;
    _detachedChatPanel.style.right = 'auto';
    _detachedChatPanel.style.bottom = 'auto';
    _detachedChatPanel.style.width = `${geo.width}px`;
    _detachedChatPanel.style.height = `${geo.height}px`;
    _detachedChatPanel.style.maxHeight = '';
    localStorage.setItem(DETACHED_CHAT_GEO_KEY, JSON.stringify(geo));
}

export function detachAdventureCompanion({ persist = true } = {}) {
    if (!_chatOpen || !_panel || _detachedChatPanel) return;
    const view = _panel.querySelector('#rt-tutorial-view');
    if (!(view instanceof HTMLElement)) return;

    // Restore the main panel before moving the live CHAT view out of it.
    applyMorph(false);

    const floating = document.createElement('div');
    floating.id = 'rpg-tracker-adventure-companion';
    floating.className = `rpg-tracker-panel rt-detached-panel rt-adventure-companion-detached ${isDetachedChatCollapsed() ? 'rt-panel-collapsed ' : ''}${readStateComponent('global-config', { fields: ['trackerTheme'] }).value.trackerTheme || 'rt-theme-native'}`;
    floating.innerHTML = `
        <div class="rpg-tracker-header rt-chat-detached-header" id="rt-chat-detached-header">
            <div class="rpg-tracker-header-left">
                <i class="fa-solid fa-compass" aria-hidden="true"></i>
                <span>${COMPANION_HEADER_TITLE}</span>
            </div>
            <div class="rpg-tracker-header-right">
                <button type="button" class="rpg-tracker-icon-btn" id="rt-chat-collapse-btn" title="Collapse Adventure Companion" aria-label="Collapse Adventure Companion" aria-expanded="true"><i class="fa-solid fa-chevron-up"></i></button>
                <button type="button" class="rpg-tracker-icon-btn" id="rt-chat-reattach-btn" title="Re-attach Adventure Companion" aria-label="Re-attach Adventure Companion">↓</button>
            </div>
        </div>
        <div class="rt-chat-detached-body"></div>
        <div class="rt-resizer-br" title="Resize"></div>
        <div class="rt-resizer-bl" title="Resize"></div>
    `;
    const body = floating.querySelector('.rt-chat-detached-body');
    if (!(body instanceof HTMLElement)) return;
    body.appendChild(view);
    document.body.appendChild(floating);
    _detachedChatPanel = floating;
    localStorage.setItem(DETACHED_CHAT_KEY, persist ? 'true' : 'false');

    const header = floating.querySelector('#rt-chat-detached-header');
    if (header instanceof HTMLElement) {
        _destroyChatDraggable = makeDraggable(floating, header, DETACHED_CHAT_GEO_KEY);
    }
    const resizeBR = floating.querySelector('.rt-resizer-br');
    const resizeBL = floating.querySelector('.rt-resizer-bl');
    if (resizeBR instanceof HTMLElement) makeResizableBR(floating, resizeBR, DETACHED_CHAT_GEO_KEY);
    if (resizeBL instanceof HTMLElement) makeResizableBL(floating, resizeBL, DETACHED_CHAT_GEO_KEY);
    floating.querySelector('#rt-chat-reattach-btn')?.addEventListener('click', (event) => {
        event.stopPropagation();
        reattachAdventureCompanion();
    });
    floating.querySelector('#rt-chat-collapse-btn')?.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleDetachedChatCollapse();
    });

    applyDetachedChatGeometry();
    syncDetachedChatCollapseUi();
    updateChatDetachButton();
    applyMorph(true);
    syncChromeFromPrefs();
    renderTranscript();
}

export function reattachAdventureCompanion({ refresh = true, force = false } = {}) {
    if (isMobileLayout() && !force) return;
    if (!_detachedChatPanel || !_panel) {
        localStorage.setItem(DETACHED_CHAT_KEY, 'false');
        _mobileForcedDetach = false;
        return;
    }
    const floating = _detachedChatPanel;
    const view = floating.querySelector('#rt-tutorial-view');
    const trackerPane = _panel.querySelector('#rt-panel-tracker-pane');
    if (view instanceof HTMLElement && trackerPane instanceof HTMLElement) {
        trackerPane.appendChild(view);
    }
    if (_destroyChatDraggable) {
        _destroyChatDraggable();
        _destroyChatDraggable = null;
    }
    floating.remove();
    _detachedChatPanel = null;
    syncMobileDetachedMainPanelVisibility();
    localStorage.setItem(DETACHED_CHAT_KEY, 'false');
    _mobileForcedDetach = false;
    if (_panel.style.display === 'none') {
        _panel.style.display = 'flex';
        localStorage.setItem('rpg_tracker_visible', 'true');
    }
    updateChatDetachButton();
    if (_chatOpen && refresh) {
        applyMorph(true);
        syncChromeFromPrefs();
        renderTranscript();
    }
}

export function closeAdventureCompanion() {
    if (!_chatOpen) {
        if (_detachedChatPanel) reattachAdventureCompanion({ refresh: false, force: true });
        return;
    }
    companionSession?.detach();
    _editState = null;
    setBusy(false);
    if (_detachedChatPanel) reattachAdventureCompanion({ refresh: false, force: true });
    _chatOpen = false;
    localStorage.setItem(CHAT_OPEN_KEY, 'false');
    applyMorph(false);
}

export function showAdventureCompanion() {
    if (!_panel) {
        _panel = /** @type {HTMLElement|null} */ (document.getElementById('rpg-tracker-panel'));
    }
    if (!_panel) {
        toastr['warning']('State Tracker panel is not available yet.', 'CHAT');
        return;
    }

    ensureChatShell(_panel);
    bindAdventureCompanionControls(_panel);

    const agentMode = getPanelContentMode() === 'agent'
        && localStorage.getItem('rpg_tracker_agent_detached') !== 'true';
    if (agentMode) {
        const trackerTab = _panel.querySelector('#rt-panel-mode-tracker');
        if (trackerTab instanceof HTMLElement) trackerTab.click();
    }

    if (_panel.classList.contains('rt-panel-collapsed')) {
        const collapseBtn = _panel.querySelector('#rpg-tracker-collapse-btn');
        if (collapseBtn instanceof HTMLElement) collapseBtn.click();
    }

    _chatOpen = true;
    localStorage.setItem(CHAT_OPEN_KEY, 'true');
    if (isMobileLayout()) {
        const restoreManualDetach = isAdventureCompanionDetached();
        _mobileForcedDetach = !restoreManualDetach;
        detachAdventureCompanion({ persist: restoreManualDetach });
    } else if (isAdventureCompanionDetached()) detachAdventureCompanion();
    else applyMorph(true);
    syncChromeFromPrefs();
    renderTranscript();
    void session().open();
    const input = chatUiRoot()?.querySelector('#rt-tutorial-input');
    if (input instanceof HTMLTextAreaElement && shouldAutoFocusChatInput()) {
        setTimeout(() => input.focus(), 50);
    }
}

export function toggleAdventureCompanion() {
    if (_chatOpen) closeAdventureCompanion();
    else showAdventureCompanion();
}

export function openAdventureCompanion() {
    let panel = document.getElementById('rpg-tracker-panel');
    if (!(panel instanceof HTMLElement)) {
        toastr['warning']('State Tracker panel is not available yet.', 'CHAT');
        return;
    }
    _panel = panel;
    if (panel.style.display === 'none') {
        panel.style.display = 'flex';
        localStorage.setItem('rpg_tracker_visible', 'true');
    }
    ensureChatShell(panel);
    showAdventureCompanion();
}

function readLookbackFromUi() {
    const mp = activeModePrefs();
    const root = chatUiRoot();
    const allChk = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-tutorial-lookback-all'));
    const lookbackInp = /** @type {HTMLInputElement|null} */ (root?.querySelector('#rt-tutorial-lookback'));
    mp.lookbackAll = !!allChk?.checked;
    if (!mp.lookbackAll && lookbackInp) {
        let n = parseInt(String(lookbackInp.value).trim(), 10);
        if (!Number.isFinite(n) || n < 0) n = 0;
        n = Math.min(100, n);
        lookbackInp.value = String(n);
        mp.lookback = n;
    }
    const write = savePrefs(_prefs);
    void write.then(() => syncLookbackUi(), () => {});
    return write;
}

let companionSession = null;
function session() {
    companionSession ||= createCompanionSession({
        capture: captureCompanionRequest,
        getHistory: () => _prefs.companion.history,
        options: () => ({ headers: getRequestHeaders() }),
        refresh: async (chatId, event) => {
            if (event?.temporary) {
                if (!isTemporaryUnloaded()) return;
                if (event.stage === 'queued' && event.runId && !recordedTempUsers.has(event.runId)) {
                    recordedTempUsers.add(event.runId);
                    _prefs.companion = companionWithPreservedLookback([
                        ..._prefs.companion.history,
                        { role: 'user', content: String(event.text || '').trim() },
                    ]);
                    renderTranscript();
                } else if (event.stage === 'terminal' && event.run?.status === 'succeeded'
                    && typeof event.run.output?.content === 'string' && !recordedTempReplies.has(event.run.id)) {
                    recordedTempReplies.add(event.run.id);
                    _prefs.companion = companionWithPreservedLookback([
                        ..._prefs.companion.history,
                        { role: 'assistant', content: event.run.output.content },
                    ]);
                    renderTranscript();
                }
                return;
            }
            await refreshDatabaseCampaign(chatId, { force: true });
            if (resolveActiveChatId() !== chatId) return;
            loadCompanionForChat(chatId);
            renderTranscript();
        },
        adoptGeneration: observeQueuedGeneration,
        view: { onStatus(run, error) {
            const pending = !!(run && !['succeeded', 'cancelled'].includes(run.status));
            const isFailed = !error && run?.status === 'failed';
            const isWorking = pending && !isFailed && !error;
            setBusy(pending || !!error);
            const root = chatUiRoot();
            if (!root) return;
            const thinking = root.querySelector('#companion-thinking-container');
            const errorBox = root.querySelector('#companion-error-container');
            thinking?.classList?.toggle('hidden', !isWorking);
            const box = getMessageEl();
            if (isWorking && box) box.scrollTop = box.scrollHeight;
            if (!errorBox) return;
            if (!error && !isFailed) {
                errorBox.classList?.add('hidden');
                return;
            }
            const message = error?.message || run.error?.message || 'Companion work failed.';
            const actions = error ? ['reconnect'] : ['retry', 'cancel'];
            const renderKey = `${message}\u0000${actions.join(',')}`;
            if (errorBox.dataset?.rtErrorKey !== renderKey) {
                if (errorBox.dataset) errorBox.dataset.rtErrorKey = renderKey;
                errorBox.replaceChildren?.();
                const text = document.createElement('span');
                text.className = 'companion-thinking-text';
                text.textContent = message;
                errorBox.appendChild(text);
                for (const action of actions) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'companion-cancel-btn';
                    button.textContent = { retry: 'Retry', cancel: 'Cancel', reconnect: 'Reconnect' }[action];
                    button.addEventListener('click', () => { void session().act(action); });
                    errorBox.appendChild(button);
                }
            }
            errorBox.classList?.remove('hidden');
        } },
    });
    return companionSession;
}

async function sendMessage() {
    if (!_panel || _busy || _mutatingTranscript) return;
    const input = chatUiRoot()?.querySelector('#rt-tutorial-input');
    const text = (input?.value || '').trim();
    if (!text) return;
    setBusy(true);
    try {
        await session().submit(text);
        if (input) input.value = '';
    } catch (error) {
        console.error('[CHAT]', error);
        toastr.error(error.message || 'Companion could not be started.', 'CHAT');
        if (!session().run) setBusy(false);
    }
}

function startEditMessage(index) {
    if (_busy || _mutatingTranscript) return;
    const chatId = resolveActiveChatId();
    if (!chatId) {
        if (!isTemporaryUnloaded()) return;
        const history = normalizeEditableHistory(_prefs.companion.history);
        if (!Number.isInteger(index) || index < 0 || index >= history.length) return;
        _editState = {
            chatId: null,
            index,
            revision: null,
            role: history[index].role,
            originalContent: history[index].content,
            draft: history[index].content,
        };
        renderTranscript({ preserveScroll: true });
        return;
    }
    const component = readStateComponent('companion', { chatId, fields: ['adventureCompanion'] });
    if (_companionRevision !== null && component.revision !== _companionRevision) {
        loadCompanionForChat(chatId);
        renderTranscript({ preserveScroll: true });
        toastr.warning('Companion transcript updated. Please try editing again.', 'CHAT');
        return;
    }
    const history = normalizeEditableHistory(component.value.adventureCompanion?.history || []);
    if (!Number.isInteger(index) || index < 0 || index >= history.length) return;
    _editState = {
        chatId,
        index,
        revision: component.revision,
        role: history[index].role,
        originalContent: history[index].content,
        draft: history[index].content,
    };
    renderTranscript({ preserveScroll: true });
}

function cancelEditMessage() {
    if (!_editState || _mutatingTranscript) return;
    _editState = null;
    renderTranscript({ preserveScroll: true });
}

/**
 * Edit an acknowledged Adventure Companion transcript message (user or assistant)
 * and commit the updated transcript through the `companion` component.
 *
 * @param {number} index
 * @param {string} content
 * @param {{ expectedRevision?: number, expectedRole?: 'user'|'assistant' }} [options]
 * @returns {Promise<boolean>}
 */
export async function editAdventureCompanionMessage(index, content, { expectedRevision, expectedRole } = {}) {
    if (_busy || _mutatingTranscript) return false;
    const nextContent = String(content ?? '').trim();
    if (!nextContent) {
        toastr.warning('Message cannot be empty. Delete the message instead.', 'CHAT');
        return false;
    }
    const chatId = resolveActiveChatId();
    if (!chatId) {
        if (!isTemporaryUnloaded()) return false;
        const history = normalizeEditableHistory(_prefs.companion.history);
        if (!Number.isInteger(index) || index < 0 || index >= history.length
            || (expectedRole && history[index].role !== expectedRole)) {
            toastr.error('Companion message could not be matched. Reopen the editor before saving.', 'CHAT');
            return false;
        }
        if (history[index].content === nextContent) {
            if (_editState?.index === index) {
                _editState = null;
                renderTranscript({ preserveScroll: true });
            }
            return true;
        }
        const nextHistory = history.map((msg, i) => (i === index ? { ...msg, content: nextContent } : msg));
        if (transcriptByteLength(nextHistory) > MAX_TRANSCRIPT_BYTES) {
            toastr.error('Edited message exceeds the Companion transcript size limit.', 'CHAT');
            return false;
        }
        _prefs.companion = companionWithPreservedLookback(nextHistory);
        _editState = null;
        renderTranscript({ preserveScroll: true });
        return true;
    }
    const component = readStateComponent('companion', { chatId, fields: ['adventureCompanion'] });
    const revision = expectedRevision ?? _companionRevision ?? component.revision;
    if (component.revision !== revision) {
        toastr.error('Companion transcript changed. Reopen the editor before saving.', 'CHAT');
        return false;
    }
    const history = normalizeEditableHistory(component.value.adventureCompanion?.history || []);
    if (!Number.isInteger(index) || index < 0 || index >= history.length
        || (expectedRole && history[index].role !== expectedRole)) {
        toastr.error('Companion message could not be matched. Reopen the editor before saving.', 'CHAT');
        return false;
    }
    if (history[index].content === nextContent) {
        if (_editState?.index === index) {
            _editState = null;
            renderTranscript({ preserveScroll: true });
        }
        return true;
    }
    const nextHistory = history.map((msg, i) => (i === index ? { ...msg, content: nextContent } : msg));
    if (transcriptByteLength(nextHistory) > MAX_TRANSCRIPT_BYTES) {
        toastr.error('Edited message exceeds the Companion transcript size limit.', 'CHAT');
        return false;
    }
    _mutatingTranscript = true;
    syncTranscriptControlStates();
    try {
        await commitCampaignValues(
            { adventureCompanion: { ...component.value.adventureCompanion, history: nextHistory } },
            { chatId, component: 'companion', expectedRevision: revision },
        );
        _editState = null;
        if (resolveActiveChatId() === chatId) {
            loadCompanionForChat(chatId);
            renderTranscript({ preserveScroll: true });
        }
        return true;
    } catch (error) {
        toastr.error(error.message || 'Companion message was not saved.', 'CHAT');
        return false;
    } finally {
        _mutatingTranscript = false;
        syncTranscriptControlStates();
    }
}

async function saveEditMessage() {
    if (!_editState) return false;
    if (_editState.chatId !== resolveActiveChatId()) {
        _editState = null;
        renderTranscript({ preserveScroll: true });
        return false;
    }
    const editInput = chatUiRoot()?.querySelector('.rt-tutorial-msg-edit-input');
    const draft = typeof editInput?.value === 'string' ? editInput.value : _editState.draft;
    return editAdventureCompanionMessage(_editState.index, draft, {
        expectedRevision: _editState.revision,
        expectedRole: _editState.role,
    });
}

/**
 * Delete an acknowledged Adventure Companion transcript message (user or assistant)
 * and commit the updated transcript through the `companion` component.
 *
 * @param {number} index
 * @param {{ expectedRevision?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function deleteAdventureCompanionMessage(index, { expectedRevision } = {}) {
    if (_busy || _mutatingTranscript) return false;
    const chatId = resolveActiveChatId();
    if (!chatId) {
        if (!isTemporaryUnloaded()) return false;
        const history = normalizeEditableHistory(_prefs.companion.history);
        if (!Number.isInteger(index) || index < 0 || index >= history.length) return false;
        _prefs.companion = companionWithPreservedLookback(history.filter((_, i) => i !== index));
        _editState = null;
        renderTranscript({ preserveScroll: true });
        return true;
    }
    const component = readStateComponent('companion', { chatId, fields: ['adventureCompanion'] });
    const revision = expectedRevision ?? _companionRevision ?? component.revision;
    if (component.revision !== revision) {
        toastr.error('Companion transcript changed. Refreshing before deleting.', 'CHAT');
        loadCompanionForChat(chatId);
        renderTranscript({ preserveScroll: true });
        return false;
    }
    const history = normalizeEditableHistory(component.value.adventureCompanion?.history || []);
    if (!Number.isInteger(index) || index < 0 || index >= history.length) return false;
    const nextHistory = history.filter((_, i) => i !== index);
    _mutatingTranscript = true;
    syncTranscriptControlStates();
    try {
        await commitCampaignValues(
            { adventureCompanion: { ...component.value.adventureCompanion, history: nextHistory } },
            { chatId, component: 'companion', expectedRevision: component.revision },
        );
        _editState = null;
        if (resolveActiveChatId() === chatId) {
            loadCompanionForChat(chatId);
            renderTranscript({ preserveScroll: true });
        }
        return true;
    } catch (error) {
        toastr.error(error.message || 'Companion message was not deleted.', 'CHAT');
        return false;
    } finally {
        _mutatingTranscript = false;
        syncTranscriptControlStates();
    }
}

async function clearChat() {
    if (_busy || _mutatingTranscript) return;
    const chatId = resolveActiveChatId();
    if (!chatId) {
        if (!isTemporaryUnloaded()) return;
        _prefs.companion = companionWithPreservedLookback([]);
        _editState = null;
        renderTranscript();
        return;
    }
    const component = readStateComponent('companion', { chatId, fields: ['adventureCompanion'] });
    _mutatingTranscript = true;
    syncTranscriptControlStates();
    try {
        await commitCampaignValues({ adventureCompanion: { ...component.value.adventureCompanion, history: [] } },
            { chatId, component: 'companion', expectedRevision: component.revision });
        _editState = null;
        if (resolveActiveChatId() === chatId) { loadCompanionForChat(chatId); renderTranscript(); }
    } catch (error) {
        toastr.error(error.message || 'Companion transcript was not cleared.', 'CHAT');
    } finally {
        _mutatingTranscript = false;
        syncTranscriptControlStates();
    }
}

export function bindAdventureCompanion(panel) {
    if (!(panel instanceof HTMLElement)) return;
    _panel = panel;
    ensureChatShell(panel);
    bindAdventureCompanionControls(panel);
    // Ensure header button label is CHAT even before opening
    const btn = panel.querySelector('#rpg-tracker-help-btn');
    if (btn instanceof HTMLElement) {
        btn.textContent = 'CHAT';
        btn.title = 'CHAT';
    }
    if (!_chatResizeBound && typeof window !== 'undefined') {
        _chatResizeBound = true;
        window.addEventListener('resize', () => {
            if (isMobileLayout()) {
                if (_chatOpen && !_detachedChatPanel) {
                    _mobileForcedDetach = true;
                    detachAdventureCompanion({ persist: false });
                } else if (_detachedChatPanel) {
                    applyDetachedChatGeometry();
                }
                return;
            }
            if (!_detachedChatPanel) return;
            if (_mobileForcedDetach) {
                reattachAdventureCompanion();
                return;
            }
            clampFloatingPanelToViewport(_detachedChatPanel, DETACHED_CHAT_GEO_KEY);
        });
    }
    // Re-hydrate companion for the active chat once panel/settings are available
    loadCompanionForChat(resolveActiveChatId());

    // Restore CHAT after the panel has been attached and its normal layout initialized.
    if (localStorage.getItem(CHAT_OPEN_KEY) === 'true' && !_chatOpen && !panel.dataset.rtCompanionOpenRestore) {
        panel.dataset.rtCompanionOpenRestore = '1';
        setTimeout(() => {
            if (_panel === panel && !_chatOpen) openAdventureCompanion();
        }, 0);
    }
}

/**
 * @param {HTMLElement} panel
 */
function bindAdventureCompanionControls(panel) {
    const helpBtn = panel.querySelector('#rpg-tracker-help-btn');
    if (helpBtn && !helpBtn.dataset.rtTutorialBound) {
        helpBtn.dataset.rtTutorialBound = '1';
        helpBtn.textContent = 'CHAT';
        helpBtn.title = 'CHAT';
        helpBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            toggleAdventureCompanion();
            if (!_chatOpen && helpBtn instanceof HTMLElement) helpBtn.blur();
        });
    }

    const backBtn = panel.querySelector('#rt-tutorial-back');
    if (backBtn && !backBtn.dataset.rtTutorialBound) {
        backBtn.dataset.rtTutorialBound = '1';
        backBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeAdventureCompanion();
        });
    }

    const detachBtn = panel.querySelector('#rt-chat-detach-btn');
    if (detachBtn && !detachBtn.dataset.rtTutorialBound) {
        detachBtn.dataset.rtTutorialBound = '1';
        detachBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_detachedChatPanel) reattachAdventureCompanion();
            else detachAdventureCompanion();
        });
    }

    const clearBtn = panel.querySelector('#rt-tutorial-clear');
    if (clearBtn && !clearBtn.dataset.rtTutorialBound) {
        clearBtn.dataset.rtTutorialBound = '1';
        clearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void clearChat().catch(() => {}); // The persistence boundary reports the error.
        });
    }

    const cancelRunBtn = panel.querySelector('#companion-cancel-btn');
    if (cancelRunBtn && !cancelRunBtn.dataset.rtTutorialBound) {
        cancelRunBtn.dataset.rtTutorialBound = '1';
        cancelRunBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void session().act('cancel');
        });
    }

    const messagesBox = panel.querySelector('#rt-tutorial-messages');
    if (messagesBox && !messagesBox.dataset.rtTutorialBound) {
        messagesBox.dataset.rtTutorialBound = '1';
        messagesBox.addEventListener('click', (e) => {
            const target = e.target instanceof Element ? e.target : null;
            const button = target?.closest?.('button[data-rt-msg-action]');
            if (!button || button.disabled) return;
            e.stopPropagation();
            const action = button.dataset?.rtMsgAction;
            const index = Number.parseInt(String(button.dataset?.msgIndex ?? ''), 10);
            if (action === 'edit') {
                startEditMessage(index);
            } else if (action === 'delete') {
                void deleteAdventureCompanionMessage(index).catch(() => {});
            } else if (action === 'save-edit') {
                void saveEditMessage().catch(() => {});
            } else if (action === 'cancel-edit') {
                cancelEditMessage();
            }
        });
        messagesBox.addEventListener('input', (e) => {
            const target = e.target;
            if (!target?.classList?.contains?.('rt-tutorial-msg-edit-input') || !_editState) return;
            _editState.draft = String(target.value ?? '');
            autoSizeEditTextarea(target);
            const saveBtn = messagesBox.querySelector('.rt-tutorial-msg-edit-save');
            if (saveBtn && 'disabled' in saveBtn) {
                saveBtn.disabled = _mutatingTranscript || !_editState.draft.trim();
            }
        });
        messagesBox.addEventListener('keydown', (e) => {
            const target = e.target;
            if (!target?.classList?.contains?.('rt-tutorial-msg-edit-input')) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelEditMessage();
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                e.stopPropagation();
                void saveEditMessage().catch(() => {});
            }
        });
    }

    const sendBtn = panel.querySelector('#rt-tutorial-send');
    if (sendBtn && !sendBtn.dataset.rtTutorialBound) {
        sendBtn.dataset.rtTutorialBound = '1';
        sendBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void sendMessage();
        });
    }

    const input = panel.querySelector('#rt-tutorial-input');
    if (input instanceof HTMLTextAreaElement && !input.dataset.rtTutorialBound) {
        input.dataset.rtTutorialBound = '1';
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
            }
        });
    }

    const lookbackInp = panel.querySelector('#rt-tutorial-lookback');
    if (lookbackInp instanceof HTMLInputElement && !lookbackInp.dataset.rtTutorialBound) {
        lookbackInp.dataset.rtTutorialBound = '1';
        lookbackInp.addEventListener('change', () => readLookbackFromUi());
        lookbackInp.addEventListener('blur', () => readLookbackFromUi());
    }

    const allChk = panel.querySelector('#rt-tutorial-lookback-all');
    if (allChk instanceof HTMLInputElement && !allChk.dataset.rtTutorialBound) {
        allChk.dataset.rtTutorialBound = '1';
        allChk.addEventListener('change', () => readLookbackFromUi());
    }

    // CHAT owns the tracker pane. Prevent the normal panel-tab handlers from
    // navigating away while the single Adventure Companion view is open.
    ['#rt-panel-mode-tracker', '#rt-panel-mode-agent'].forEach((selector) => {
        const tab = panel.querySelector(selector);
        if (!(tab instanceof HTMLElement) || tab.dataset.rtChatModeBound) return;
        tab.dataset.rtChatModeBound = '1';
        tab.addEventListener('click', (e) => {
            if (!_chatOpen || _detachedChatPanel) return;
            e.preventDefault();
            e.stopImmediatePropagation();
        }, true);
    });

    const tutorialToggle = panel.querySelector('#rt-chat-tutorial-mode');
    if (tutorialToggle instanceof HTMLInputElement && !tutorialToggle.dataset.rtTutorialBound) {
        tutorialToggle.dataset.rtTutorialBound = '1';
        tutorialToggle.addEventListener('change', () => {
            updateAdventureCompanionPreferences({ tutorialMode: tutorialToggle.checked });
        });
    }

    const tutorialInfoBtn = panel.querySelector('#rt-chat-tutorial-info-btn');
    const tutorialInfo = panel.querySelector('#rt-chat-tutorial-info');
    if (tutorialInfoBtn instanceof HTMLElement && tutorialInfo instanceof HTMLElement && !tutorialInfoBtn.dataset.rtTutorialBound) {
        tutorialInfoBtn.dataset.rtTutorialBound = '1';
        tutorialInfoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = tutorialInfo.style.display !== 'none';
            tutorialInfo.style.display = open ? 'none' : 'flex';
            tutorialInfoBtn.setAttribute('aria-expanded', String(!open));
        });
    }

    const gearBtn = panel.querySelector('#rt-chat-gear-btn');
    const gearMenu = panel.querySelector('#rt-chat-gear-menu');
    if (gearBtn && gearMenu && !gearBtn.dataset.rtTutorialBound) {
        gearBtn.dataset.rtTutorialBound = '1';
        gearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = gearMenu instanceof HTMLElement && gearMenu.style.display !== 'none';
            if (open) {
                closeGearMenu();
            } else if (gearMenu instanceof HTMLElement) {
                syncGearUi();
                gearMenu.style.display = 'flex';
                gearBtn.setAttribute('aria-expanded', 'true');
            }
        });
        document.addEventListener('click', (e) => {
            if (!(e.target instanceof Element)) return;
            if (!e.target.closest('.rt-chat-gear-wrap')) closeGearMenu();
            if (!e.target.closest('.rt-chat-tutorial-mode-wrap')) closeTutorialInfo();
        });
    }

    const loreChk = panel.querySelector('#rt-chat-inject-lore');
    if (loreChk instanceof HTMLInputElement && !loreChk.dataset.rtTutorialBound) {
        loreChk.dataset.rtTutorialBound = '1';
        loreChk.addEventListener('change', () => {
            updateAdventureCompanionPreferences({ injectLore: loreChk.checked });
        });
    }

    const memoChk = panel.querySelector('#rt-chat-inject-memo');
    if (memoChk instanceof HTMLInputElement && !memoChk.dataset.rtTutorialBound) {
        memoChk.dataset.rtTutorialBound = '1';
        memoChk.addEventListener('change', () => {
            updateAdventureCompanionPreferences({ injectMemo: memoChk.checked });
        });
    }

    const mapChk = panel.querySelector('#rt-chat-inject-map');
    if (mapChk instanceof HTMLInputElement && !mapChk.dataset.rtTutorialBound) {
        mapChk.dataset.rtTutorialBound = '1';
        mapChk.addEventListener('change', () => {
            updateAdventureCompanionPreferences({ injectMap: mapChk.checked });
        });
    }

}

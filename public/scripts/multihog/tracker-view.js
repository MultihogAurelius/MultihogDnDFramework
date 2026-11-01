import { runtimeState } from '../extensions/multihog/src/app/runtime-state.js';
import { readTrackerDisplayState } from './tracker-display-state.js';
import { parseQuestsFromMemo, isArchivedQuestStatus, extractCurrentTimeStr, computeDelta } from '../extensions/multihog/memo-processor.js';
import { getTrackerHistoryIndex } from './tracker-history-selection.js';
import { readPanelUi } from './panel-ui-state.js';
import { buildCombatDisplayMemo } from '../extensions/multihog/src/state/combat-persistence.js';
import { getActiveChatId } from '../extensions/multihog/state-manager.js';
import { loadCollapsed, loadDetached, renderTabModeView, renderMemoAsCards, renderQuestLog, renderBottomXpBar, getTimeOfDayInfo } from '../extensions/multihog/renderer.js';
import { captureXpGainAnimationState, playXpGainAnimation } from '../extensions/multihog/src/ui/panel/xp-gain-animation.js';
import { captureBarChangeAnimationState, playBarChangeAnimations } from '../extensions/multihog/src/ui/panel/bar-change-animation.js';
import { bindRenderedCardEvents } from '../extensions/multihog/src/ui/panel/card-events.js';
import { isCharacterCreatorPanelOpen } from './character-creator-state.js';
import { showCharacterRollPanel } from '../extensions/multihog/character-creator.js';
import { getCurrentLocationText } from '../extensions/multihog/immersion.js';
import { createDetachedPanel } from '../extensions/multihog/src/ui/panel/detached-panel.js';
import { checkAndTriggerAutoGenerations } from '../extensions/multihog/portraits.js';
import { renderCommittedMemo } from './raw-memo-editor.js';
import { refreshDayNightCycleFromMemo, applyPanelBackgroundToDom } from '../extensions/multihog/src/ui/panel/panel-appearance.js';
import { sectionPages as _sectionPages } from './tracker-render-state.js';
import { refreshAgentManifestIfVisible } from './agent-view-refresh.js';
import { refreshImmersionView } from '../extensions/multihog/src/ui/panel/panel-scene-view.js';

export const refreshAll = () => {
    refreshRenderedView();
    if (typeof runtimeState.refreshNpcManifest === 'function') {
        void runtimeState.refreshNpcManifest().catch(() => { });
    }
};

export function substituteDisplayMacros(text) {
    if (!text) return text;
    try {
        const substituteParams = SillyTavern.getContext()?.substituteParams;
        return typeof substituteParams === 'function' ? substituteParams(text) : text;
    } catch (_) {
        return text;
    }
}

export function scheduleDeferred(fn) {
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => { void fn(); }, { timeout: 2500 });
    } else {
        setTimeout(() => { void fn(); }, 0);
    }
}

/**
 * Quests for UI display: active quests from memo; archived from settings.quests when enabled.
 * @param {string} memoText
 * @returns {any[]}
 */
export function getDisplayQuests(memoText, view = readTrackerDisplayState({ layout: true })) {
    const s = { ...view.tracker, ...view.config };
    const showArchive = s.syspromptModules?.questsShowArchive !== false;
    const memoQuests = parseQuestsFromMemo(memoText);
    const activeFromMemo = memoQuests.filter(q => !isArchivedQuestStatus(q.status));

    if (!showArchive) {
        return activeFromMemo;
    }

    const memoIds = new Set(memoQuests.map(q => q.id));
    const archivedFromSettings = (s.quests || []).filter(q =>
        isArchivedQuestStatus(q.status) && !memoIds.has(q.id)
    );
    // Include archived rows still in memo until the next strip pass
    const archivedFromMemo = memoQuests.filter(q => isArchivedQuestStatus(q.status));

    const seen = new Set();
    /** @type {any[]} */
    const deduped = [];
    for (const q of [...activeFromMemo, ...archivedFromMemo, ...archivedFromSettings]) {
        if (!q?.id || seen.has(q.id)) continue;
        seen.add(q.id);
        deduped.push(q);
    }

    if (memoQuests.length > 0 || /\[QUESTS\]/i.test(memoText || '')) {
        return deduped;
    }
    if (getTrackerHistoryIndex() === -1 && s.quests && s.quests.length > 0) {
        return s.quests;
    }
    return activeFromMemo;
}

export function refreshRenderedView() {
    if (!readPanelUi('renderedViewActive')) return;
    const view = readTrackerDisplayState({ layout: true });
    const s = { ...view.tracker, ...view.config };
    const historyIndex = getTrackerHistoryIndex(view.history);
    const memo = historyIndex === -1
        ? s.currentMemo
        : view.history.memos[historyIndex];
    const displayMemo = substituteDisplayMacros(historyIndex === -1
        ? buildCombatDisplayMemo(memo, s.combatDefeatedUi)
        : memo);
    const xpAnimationContext = `${getActiveChatId() || 'global'}::${historyIndex === -1 ? 'live' : `history-${historyIndex}`}`;

    const collapsed = loadCollapsed();
    const detached = loadDetached();

    // Extract world time from THIS snapshot for frustration computation
    const timeMatch = (memo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
    const currentTime = timeMatch ? extractCurrentTimeStr(timeMatch[1]) : '';

    const el = document.getElementById('rpg-tracker-render');
    if (el) {
        const bottomXp = /** @type {HTMLElement|null} */ (document.getElementById('rt-bottom-xp-bar'));
        const xpAnimationHost = s.xpBarAtBottom === true ? bottomXp : el;
        const capturedXp = captureXpGainAnimationState(xpAnimationHost, xpAnimationContext);
        const capturedBars = captureBarChangeAnimationState(el, xpAnimationContext);
        const questsEnabled = s.syspromptModules?.quests !== false && !!(memo && memo.trim());
        let html;

        if (s.panelLayoutMode === 'tabs') {
            const questsCtx = questsEnabled ? { quests: getDisplayQuests(displayMemo, view), currentTime } : null;
            html = renderTabModeView(displayMemo, _sectionPages, questsCtx);
        } else {
            html = renderMemoAsCards(displayMemo, null, _sectionPages);
            // Append quest log section if module is enabled and we are not on the onboarding screen
            if (questsEnabled) {
                html += renderQuestLog(getDisplayQuests(displayMemo, view), currentTime, collapsed, detached);
            }
        }

        el.innerHTML = html;
        if (bottomXp) {
            const bottomXpHtml = s.xpBarAtBottom === true ? renderBottomXpBar(displayMemo) : '';
            bottomXp.innerHTML = bottomXpHtml;
            bottomXp.style.display = bottomXpHtml ? 'block' : 'none';
        }
        playXpGainAnimation(xpAnimationHost, capturedXp, xpAnimationContext);
        playBarChangeAnimations(el, capturedBars, xpAnimationContext);
        bindRenderedCardEvents(el, memo, false);

        // Restore Character Creator panel if it was open before the DOM swap (onboarding screen only)
        if (!memo || !memo.trim()) {
            const emptyEl = el.querySelector('.rt-empty');
            if (emptyEl && isCharacterCreatorPanelOpen()) {
                showCharacterRollPanel(emptyEl);
            }
        }

        // Update footer location: try parsing from recent chat status footer first, fallback to memo
        const ctx = SillyTavern.getContext();
        const locText = getCurrentLocationText(memo, ctx);
        const locLabel = locText || 'Unknown Location';
        const locTitle = locText ? `Location: ${locText}` : 'Unknown Location';
        document.querySelectorAll('#rt-footer-location, #rt-agent-footer-location').forEach((el) => {
            el.textContent = locLabel;
            el.title = locTitle;
        });

        // In Tab Mode, surface the current in-world time in the footer so it stays
        // glanceable without needing to open the Time tab.
        const footerTime = document.getElementById('rt-footer-time');
        if (footerTime) {
            if (s.panelLayoutMode === 'tabs' && currentTime) {
                const { emoji, color } = getTimeOfDayInfo(currentTime);
                footerTime.style.display = 'inline-flex';
                footerTime.style.color = color !== 'inherit' ? color : '';
                footerTime.textContent = emoji ? `${emoji} ${currentTime}` : currentTime;
                footerTime.title = `Current Time: ${currentTime}`;
            } else {
                footerTime.style.display = 'none';
            }
        }
    }

    // Update any detached panels
    detached.forEach(tag => {
        const panel = document.getElementById(`rt-detached-panel-${tag}`);
        if (panel) {
            const body = panel.querySelector('.rpg-tracker-detached-body');
            if (body) {
                const capturedXp = captureXpGainAnimationState(body, xpAnimationContext);
                const capturedBars = captureBarChangeAnimationState(body, xpAnimationContext);
                if (tag === 'QUESTS') {
                    body.innerHTML = renderQuestLog(getDisplayQuests(displayMemo, view), currentTime, collapsed, detached, 'QUESTS');
                } else {
                    body.innerHTML = renderMemoAsCards(displayMemo, tag, _sectionPages);
                }
                playXpGainAnimation(body, capturedXp, xpAnimationContext);
                playBarChangeAnimations(body, capturedBars, xpAnimationContext);
                bindRenderedCardEvents(body, memo, true);
            }
        } else {
            // Panel missing, recreate it
            createDetachedPanel(tag, { refresh: refreshRenderedView });
        }
    });

    if (historyIndex === -1) {
        scheduleDeferred(() => checkAndTriggerAutoGenerations(refreshAll));
    }

    void refreshAgentManifestIfVisible().catch(() => { });
}

export function syncMemoView() {
    const textarea = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('rpg-tracker-memo'));
    const navLabel = document.getElementById('rpg-tracker-nav-label');
    const btnBack = /** @type {HTMLButtonElement|null} */ (document.getElementById('rpg-tracker-nav-back'));
    const btnFwd = /** @type {HTMLButtonElement|null} */ (document.getElementById('rpg-tracker-nav-fwd'));
    const counter = document.getElementById('rpg-tracker-count');
    if (!textarea || !navLabel) return;

    const view = readTrackerDisplayState(), history = view.history;
    const index = getTrackerHistoryIndex(history);
    const currentPos = index + 1;

    if (getTrackerHistoryIndex() === -1) {
        // LIVE stone
        renderCommittedMemo(textarea, view.tracker.currentMemo);
        textarea.readOnly = !view.chatId;
        navLabel.classList.remove('clickable');
        navLabel.title = 'Current Live State';

    } else {
        // Snapshot stone
        textarea.value = history.memos[index];
        textarea.readOnly = true;
        navLabel.classList.add('clickable');
        navLabel.title = 'Click to RESTORE this state as LIVE';

    }

    if (currentPos === 0) {
        navLabel.textContent = '[ LIVE ]';
    } else {
        navLabel.textContent = `[ -${currentPos} 🔄 ]`;
    }

    if (btnBack) btnBack.disabled = !view.chatId || (!history.stale && currentPos >= history.memos.length);
    if (btnFwd) btnFwd.disabled = currentPos <= 0;

    if (counter) {
        counter.textContent = `~${Math.round(textarea.value.length / 2.62)} tokens`;
    }

    // Update delta panel: always show the diff that created the currently-viewed state
    const deltaPanel = document.getElementById('rpg-tracker-delta-content');
    if (deltaPanel) {
        let deltaHtml = '';
        const activeIdx = index;

        if (activeIdx === -1) {
            deltaHtml = view.tracker.lastDelta || '<span class="delta-empty">No changes yet.</span>';
        } else {
            const current = history.memos[activeIdx];
            const previous = history.memos[activeIdx + 1] || '';
            deltaHtml = computeDelta(previous, current);
        }
        deltaPanel.innerHTML = deltaHtml;
    }

    // Day/Night Cycle — tint all tracker panels + header sky badge from [TIME].
    refreshDayNightCycleFromMemo(textarea.value || '');
    applyPanelBackgroundToDom();

    refreshRenderedView();
    void refreshImmersionView();
}

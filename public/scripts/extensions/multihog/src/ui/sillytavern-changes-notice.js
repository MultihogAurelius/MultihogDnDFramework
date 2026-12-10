import { eventSource, event_types } from '../../../../events.js';
import { Popup, POPUP_RESULT, POPUP_TYPE } from '../../../../popup.js';
import { commitGlobalValues, readStateComponent } from '../state/sqlite-state-store.js';
import { getSettingsOverlayAppearance, openSettingsOverlay } from './settings-overlay.js';
import { applySettingsThemeToPopup } from './settings-popup.js';

const NOTICE_FIELD = 'sillyTavernChangesNoticeSeen';

async function showSillyTavernChangesNotice() {
    const section = document.getElementById('rt-help-sillytavern-changes');
    if (!section || readStateComponent('global-config', { fields: [NOTICE_FIELD] }).value[NOTICE_FIELD] === true) return;

    const content = /** @type {HTMLElement} */ (section.cloneNode(true));
    content.removeAttribute('id');
    let acknowledgement;
    const popup = new Popup(content, POPUP_TYPE.TEXT, '', {
        okButton: 'Got it',
        customButtons: [{ text: 'Open Multihog Help', result: POPUP_RESULT.CUSTOM1 }],
        leftAlign: true,
        allowVerticalScrolling: true,
        async onClosing() {
            const view = readStateComponent('global-config', { fields: [NOTICE_FIELD] });
            if (view.value[NOTICE_FIELD] !== true) {
                acknowledgement ??= commitGlobalValues({ [NOTICE_FIELD]: true }, { expectedRevision: view.revision });
                try {
                    await acknowledgement;
                } catch (error) {
                    console.warn('[Multihog] Could not save help notice dismissal:', error);
                    toastr.warning('The help notice may appear again on reload.', 'Multihog Help');
                }
            }
            return true;
        },
    });
    popup.dlg.classList.add('rt-help-popup', `rt-so-mode-${getSettingsOverlayAppearance()}`);
    applySettingsThemeToPopup(popup);
    popup.dlg.setAttribute('aria-label', content.querySelector('h3').textContent);

    if (await popup.show() === POPUP_RESULT.CUSTOM1) {
        openSettingsOverlay('help');
        document.querySelector('#rt-settings-overlay .rt-so-tab-btn[data-tab="help"]')?.focus();
    }
}

export function installSillyTavernChangesNotice() {
    eventSource.once(event_types.APP_READY, () => {
        void showSillyTavernChangesNotice().catch(error => {
            console.error('[Multihog] Help notice failed:', error);
        });
    });
}

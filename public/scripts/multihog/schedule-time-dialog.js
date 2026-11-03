import { callGenericPopup, POPUP_TYPE } from '../popup.js';

/** Native application input keeps schedule editing available without browser dialogs. */
export async function promptScheduleTime(message, initial = '') {
    const content = document.createElement('div');
    content.textContent = message;
    content.style.whiteSpace = 'pre-line';
    const value = await callGenericPopup(content, POPUP_TYPE.INPUT, initial, { okButton: 'Apply', cancelButton: 'Cancel' });
    return typeof value === 'string' ? value : null;
}

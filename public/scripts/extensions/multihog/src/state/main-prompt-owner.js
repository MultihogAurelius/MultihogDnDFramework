import { saveSettings } from '../app/runtime-bridge.js';

const MAIN_TEXTAREA_ID = 'main_prompt_quick_edit_textarea';

function promptStore() {
    try {
        const settings = globalThis.SillyTavern?.getContext?.()?.chatCompletionSettings;
        if (settings && typeof settings === 'object') return settings;
    } catch { /* host not ready */ }
    return globalThis.oai_settings && typeof globalThis.oai_settings === 'object' ? globalThis.oai_settings : null;
}

export function getLiveMainSyspromptText() {
    const textarea = typeof document === 'undefined' ? null : document.getElementById(MAIN_TEXTAREA_ID);
    if (textarea) return String(textarea.value ?? '');
    const store = promptStore();
    const main = store?.prompts?.find?.(item => item?.identifier === 'main');
    return String(main?.content ?? store?.main_prompt ?? '');
}

export function setLiveMainSyspromptText(text) {
    const value = String(text ?? '');
    let wrote = false;
    const store = promptStore();
    if (store) {
        const main = store.prompts?.find?.(item => item?.identifier === 'main');
        if (main) main.content = value;
        store.main_prompt = value;
        wrote = true;
    }
    const textarea = typeof document === 'undefined' ? null : document.getElementById(MAIN_TEXTAREA_ID);
    if (textarea) {
        textarea.value = value;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('blur', { bubbles: true }));
        wrote = true;
    }
    if (wrote) void saveSettings();
    return wrote;
}

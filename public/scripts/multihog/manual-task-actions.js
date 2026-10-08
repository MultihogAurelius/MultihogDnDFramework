import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';

/** Capture before dialogs or saves yield; late UI results never attach to another view. */
export function captureManualTask({ submit, label, getIdentity = getChatIdentity, getViewSignal = getChatViewSignal,
    notifyError = message => globalThis.toastr?.error(message, label) }) {
    const chatId = getIdentity().chatId;
    const signal = getViewSignal();
    const isCurrent = () => !signal.aborted && getIdentity().chatId === chatId;
    const detached = () => ({ success: false, status: 'detached', detached: true, chatId });
    return {
        isCurrent,
        async run(options = {}) {
            if (!isCurrent()) return detached();
            try {
                const result = await submit(structuredClone(options));
                if (!isCurrent() || result.detached) return detached();
                return { ...result, success: result.status === 'finalized' };
            } catch (error) {
                if (!isCurrent()) return detached();
                const message = error.message || `${label} task failed.`;
                notifyError(message);
                return { success: false, status: 'failed', code: error.code, message, chatId };
            }
        },
    };
}

let submitter = null;

/**
 * Registers the core chat controller.
 * @param {(request:{text:string, source:string}) => Promise<unknown>} handler
 * @returns {() => void}
 */
export function registerUserMessageSubmitter(handler) {
    if (typeof handler !== 'function') throw new TypeError('A chat submission handler is required.');
    submitter = handler;
    return () => {
        if (submitter === handler) submitter = null;
    };
}

/**
 * Submits a first-party user turn without mutating chat input DOM controls.
 * @param {string} text
 * @param {{source?:string}} [options]
 * @returns {Promise<unknown>}
 */
export async function submitUserMessage(text, { source = 'first-party' } = {}) {
    const value = String(text ?? '');
    if (!value.trim()) throw new Error('A non-empty user message is required.');
    if (!submitter) throw new Error('The chat controller is not ready.');
    return submitter({ text: value, source: String(source || 'first-party') });
}

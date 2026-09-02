const handlers = new Set();

/**
 * Registers a first-party message renderer. The returned function removes it.
 * Renderers receive only the message that core just rendered; they never need
 * to observe or rescan the entire chat DOM.
 */
export function registerMessageRenderHandler(handler) {
    if (typeof handler !== 'function') throw new TypeError('Message render handler must be a function.');
    handlers.add(handler);
    return () => handlers.delete(handler);
}

/** Called by the core chat renderer after message HTML is installed. */
export function notifyMessageRendered(detail) {
    if (typeof HTMLElement === 'undefined' || !(detail?.messageElement instanceof HTMLElement)) return;
    for (const handler of handlers) {
        try {
            handler(detail);
        } catch (error) {
            console.error('[Message Renderer] First-party renderer failed.', error);
        }
    }
}

import { afterEach, describe, expect, it, vi } from 'vitest';

import { notifyMessageRendered, registerMessageRenderHandler } from '../../../message-render-service.js';

afterEach(() => vi.unstubAllGlobals());

describe('first-party message render service', () => {
    it('notifies registered renderers for only the rendered message', () => {
        class TestElement {}
        vi.stubGlobal('HTMLElement', TestElement);
        const messageElement = new TestElement();
        const calls = [];
        const unregister = registerMessageRenderHandler(detail => calls.push(detail));
        try {
            notifyMessageRendered({ messageElement, messageId: 7, streaming: true });
            expect(calls).toEqual([{ messageElement, messageId: 7, streaming: true }]);
        } finally {
            unregister();
        }
        notifyMessageRendered({ messageElement, messageId: 8, streaming: false });
        expect(calls).toHaveLength(1);
    });
});

import { expect, test } from '@jest/globals';
import { createProviderDispatcher } from '../src/multihog/provider-dispatch.js';

test.each(['\n', '\r\n'])('native fetch streams decode fragmented UTF-8 and %j frames', async newline => {
    const payload = { choices: [{ delta: { content: 'Hello, 世界 🐉' } }] };
    const wire = `: keepalive${newline}${newline}data: ${JSON.stringify(payload)}${newline}${newline}data: [DONE]${newline}${newline}`;
    const bytes = new TextEncoder().encode(wire);
    const response = new Response(new ReadableStream({
        start(controller) {
            // Exercise boundaries inside UTF-8 characters and CRLF delimiters.
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
        },
    }));
    const provider = createProviderDispatcher({ fetchImpl: async () => response });
    const events = [];
    for await (const event of provider.dispatch({
        profile: { provider: 'openai', config: { model: 'test' } },
        secrets: { apiKey: 'test-key' }, messages: [],
    })) events.push(event);
    expect(events).toEqual([
        { type: 'delta', text: 'Hello, 世界 🐉' },
        { type: 'done', finishReason: 'stop' },
    ]);
});

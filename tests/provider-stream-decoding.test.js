import { expect, test } from '@jest/globals';
import { buildProviderRequest, createProviderDispatcher } from '../src/multihog/provider-dispatch.js';

test('provider requests preserve snapshotted sampler policy', () => {
    const request = buildProviderRequest({
        profile: { provider: 'openrouter', config: { model: 'test/model', temperature: 0.2,
            max_tokens: 1200, top_p: 0.8, top_k: 40, min_p: 0.03, repetition_penalty: 1.1,
            presence_penalty: 0.1, frequency_penalty: 0.2, reasoning: { effort: 'medium', exclude: false } } },
        secrets: { apiKey: 'secret' }, messages: [],
    });
    expect(request.body).toMatchObject({
        model: 'test/model', temperature: 0.2, max_tokens: 1200, top_p: 0.8, top_k: 40,
        min_p: 0.03, repetition_penalty: 1.1, presence_penalty: 0.1, frequency_penalty: 0.2,
        reasoning: { effort: 'medium', exclude: false },
    });
});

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

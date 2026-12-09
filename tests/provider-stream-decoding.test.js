import { expect, jest, test } from '@jest/globals';
import { stripVTControlCharacters } from 'node:util';
import { buildProviderRequest, createProviderDispatcher, formatProviderRequestTrace, providerRequestTrace, PROVIDER_CHAT_URLS, resolveGenerationSecrets } from '../src/multihog/provider-dispatch.js';

const requestInput = () => ({ profile: { provider: 'openai', config: { model: 'test' } },
    secrets: { apiKey: 'test-key' }, messages: [{ role: 'user', content: 'Hello.' }] });

async function collect(response, input = requestInput()) {
    const events = [];
    const dispatcher = createProviderDispatcher({ fetchImpl: async () => response });
    for await (const event of dispatcher.dispatch(input)) events.push(event);
    return events;
}

test('keyless Custom profiles dispatch without Authorization while retaining saved keys', async () => {
    const profile = { provider: 'custom', config: { endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: 'qwen' },
        secretRefs: { apiKey: 'api_key_custom' } };
    const dispatcher = createProviderDispatcher({ readSecret: () => '', fetchImpl: async (url, init) => {
        expect(url).toBe(profile.config.endpoint);
        expect(init.headers).not.toHaveProperty('Authorization');
        return Response.json({ choices: [{ message: { content: 'Ready.' } }] });
    } });
    const request = { profile, stream: false, messages: [] };
    await expect(dispatcher.dispatch(request).next()).resolves.toMatchObject({ value: { text: 'Ready.' } });
    const secrets = resolveGenerationSecrets({}, profile.secretRefs, { readSecret: () => 'saved-custom-key' });
    expect(buildProviderRequest({ ...request, secrets }).headers.Authorization).toBe('Bearer saved-custom-key');
    expect(() => resolveGenerationSecrets({}, { apiKey: { key: 'api_key_custom', id: 'named-key' } }, { readSecret: () => '' }))
        .toThrow(expect.objectContaining({ code: 'PROVIDER_SECRET_MISSING' }));
    expect(() => buildProviderRequest({ ...request, profile: { provider: 'openrouter', config: { model: 'cloud' } } }))
        .toThrow(expect.objectContaining({ code: 'PROVIDER_SECRET_MISSING' }));
});

test('distinguishes a timed-out completion body from invalid JSON', async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new DOMException('timeout', 'TimeoutError')); } });
    await expect(collect(new Response(body), { ...requestInput(), stream: false })).rejects.toMatchObject({
        code: 'PROVIDER_RESPONSE_TIMEOUT', status: 504,
    });
});

test('rejects a provider error finish reason even after receiving partial text', async () => {
    const partial = { choices: [{ delta: { content: 'Unfinished' } }] };
    const failure = { choices: [{ delta: {}, finish_reason: 'error' }] };
    const wire = [partial, failure].map(packet => `data: ${JSON.stringify(packet)}\n\n`).join('');
    await expect(collect(new Response(wire))).rejects.toMatchObject({ code: 'PROVIDER_DISPATCH_FAILED' });
});

test.each([['openai', true], ['openai', false], ['custom', true], ['custom', false]])(
    'normalizes opt-in %s Narrator token probabilities (stream=%s)', async (provider, stream) => {
        const input = requestInput();
        input.profile.provider = provider;
        if (provider === 'custom') input.profile.config.endpoint = 'http://localhost:1234/v1/chat/completions';
        input.stream = stream;
        input.purpose = 'narrator';
        input.profile.config.tokenProbabilities = true;
        const choice = { [stream ? 'delta' : 'message']: { content: 'Hello' }, finish_reason: 'stop',
            logprobs: { content: [null, { token: 'Hello', logprob: -0.1,
                top_logprobs: [{ token: 'test-key', logprob: -2 }] }] } };
        const json = JSON.stringify({ choices: [choice] });
        expect(buildProviderRequest(input).body).toMatchObject({ logprobs: true, top_logprobs: 5 });
        expect(buildProviderRequest({ ...input, purpose: 'state-tracker' }).body).not.toHaveProperty('logprobs');
        const events = await collect(new Response(stream ? `data: ${json}\n\n` : json), input);
        expect(events).toContainEqual({ type: 'token_probabilities', tokens: [
            { token: 'Hello', topLogprobs: [['[redacted]', -2], ['Hello', -0.1]] },
        ] });
    });

test.each([
    ['openai', 'gpt-5.6-terra'],
    ['openrouter', 'openai/o3-mini'],
    ['openai', 'gpt-4-vision-preview'],
    ['groq', 'llama'],
])('does not send logprob parameters to unsupported %s model %s', (provider, model) => {
    const input = requestInput();
    input.profile = { provider, config: { model, tokenProbabilities: true } };
    expect(buildProviderRequest({ ...input, purpose: 'narrator' }).body).not.toHaveProperty('logprobs');
});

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

test('provider requests repair legacy SillyTavern reasoning values', () => {
    const automatic = buildProviderRequest({
        profile: { provider: 'openrouter', config: { model: 'test/model', reasoning: { effort: 'auto', exclude: false } } },
        secrets: { apiKey: 'secret' }, messages: [],
    });
    expect(automatic.body.reasoning).toEqual({ exclude: false });
    const minimum = buildProviderRequest({
        profile: { provider: 'openrouter', config: { model: 'test/model', reasoning: { effort: 'min', exclude: true } } },
        secrets: { apiKey: 'secret' }, messages: [],
    });
    expect(minimum.body.reasoning).toEqual({ effort: 'minimal', exclude: true });
});

test('provider console traces contain the exact body but redact secrets and authenticated URLs', () => {
    const trace = providerRequestTrace({ purpose: 'state-tracker', runId: 'run-1', jobId: 'job-1' }, {
        url: 'https://user:password@example.test/v1/chat?api_key=secret-value&region=eu',
        publicRequest: { provider: 'custom', model: 'test/model' },
        body: { model: 'test/model', messages: [{ role: 'user', content: 'Never print secret-value.' }] },
    }, { apiKey: 'secret-value' });
    expect(trace).toMatchObject({
        purpose: 'state-tracker', runId: 'run-1', jobId: 'job-1', provider: 'custom', model: 'test/model',
        body: { messages: [{ role: 'user', content: 'Never print [redacted].' }] },
    });
    const encoded = JSON.stringify(trace);
    expect(encoded).not.toContain('secret-value');
    expect(encoded).not.toContain('user:password');
    expect(trace.url).toContain('region=eu');
    expect(trace.url).toContain('api_key=%5Bredacted%5D');
});

test('terminal traces render actual line breaks and retain redacted message metadata', () => {
    const trace = providerRequestTrace({ purpose: 'narrator' }, {
        url: 'https://example.test', body: { temperature: 0.5, messages: [
            { role: 'system', content: 'Rules\r\n\r\nRead this.\u001b[2J' },
            { role: 'user', name: 'Player', content: [
                { type: 'text', text: 'First line\nSecond line: test-key' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,fixture-bytes' } },
            ] },
        ] },
    }, { apiKey: 'test-key' });
    const output = stripVTControlCharacters(formatProviderRequestTrace(trace));
    expect(output).toContain('Message 1 · system ---\nRules\n\nRead this.\\u001b[2J');
    expect(output).toContain('First line\nSecond line: [redacted]');
    expect(output).toContain('"name": "Player"');
    expect(output).toContain('"temperature": 0.5');
    expect(output).toContain('[inline media omitted]');
    expect(output).not.toMatch(/test-key|fixture-bytes/);
});

test.each([false, true])('terminal summarizes requests and prints model output and tool arguments (stream=%s)', async stream => {
    const request = { ...requestInput(), stream, purpose: 'lorebook-agent', jobId: 'lore-job' };
    const message = { content: 'Found test-key.\nReady.\u001b[2J', tool_calls: [
        { id: 'tool-1', index: 0, function: { name: 'commit', arguments: '{"content":"test-key"}' } },
    ] };
    const payload = JSON.stringify({ choices: [{ [stream ? 'delta' : 'message']: message, finish_reason: 'tool_calls' }] });
    const dispatcher = createProviderDispatcher({ logProviderTraffic: true,
        fetchImpl: async () => new Response(stream ? `data: ${payload}\n\n` : payload) });
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
        const events = [];
        for await (const event of dispatcher.dispatch(request)) events.push(event);
        expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' });
        expect(info).toHaveBeenCalledTimes(2);
        const [requestLog, responseLog] = info.mock.calls.map(([line]) => stripVTControlCharacters(line));
        expect(requestLog).toContain('lorebook-agent provider request (openai/test');
        expect(requestLog).not.toContain('Hello.');
        const requestId = /request ([\da-f-]+)/.exec(requestLog)?.[1];
        expect(responseLog).toContain(`lorebook-agent provider response (request ${requestId}, job lore-job, finish tool_calls)`);
        expect(responseLog).toContain('commit (tool-1)\n{"content":"[redacted]"}');
        expect(responseLog).toContain('Found [redacted].\nReady.\\u001b[2J');
        expect(responseLog).not.toContain('test-key');
    } finally {
        info.mockRestore();
    }
});

test('redacts credential echoes across SSE frames without buffering ordinary prose', async () => {
    const frames = [
        { content: 'Answer test-', reasoning: 'Thinking test-', tool_calls: [
            { index: 0, id: 'call', function: { name: 'tool', arguments: '{"text":"test-' } },
        ] },
        { content: 'key remains. test-', reasoning: 'key.', tool_calls: [
            { index: 0, function: { arguments: 'key"}' } },
        ] },
    ];
    const wire = frames.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    expect(await collect(new Response(wire))).toEqual([
        { type: 'delta', text: 'Answer ' },
        { type: 'reasoning', text: 'Thinking ' },
        { type: 'delta', text: '[redacted] remains. ' },
        { type: 'reasoning', text: '[redacted].' },
        { type: 'delta', text: 'test-' },
        { type: 'tool_call', id: 'call', name: 'tool', arguments: '{"text":"[redacted]"}' },
        { type: 'done', finishReason: 'stop' },
    ]);
});

test('redacts nonstreaming response echoes and withholds secret reader errors', async () => {
    const response = Response.json({ choices: [{ message: { content: 'Echo test-key', reasoning_content: 'test-key' } }] });
    expect(await collect(response, { ...requestInput(), stream: false })).toEqual([
        { type: 'delta', text: 'Echo [redacted]' },
        { type: 'reasoning', text: '[redacted]' },
        { type: 'done', finishReason: 'stop' },
    ]);
    const overlapping = Response.json({ choices: [{ message: { content: 'Echo text' } }] });
    expect(await collect(overlapping, { ...requestInput(), secrets: { apiKey: 'text' }, stream: false })).toContainEqual({
        type: 'delta', text: 'Echo [redacted]',
    });
    const dispatcher = createProviderDispatcher({ readSecret: () => { throw new Error('private credential'); } });
    const input = { ...requestInput(), secrets: undefined };
    input.profile.secretRefs = { apiKey: 'provider' };
    await expect(dispatcher.dispatch(input).next()).rejects.toMatchObject({
        code: 'PROVIDER_SECRET_UNAVAILABLE', status: 503, message: 'The server secret authority is unavailable.',
    });
    await expect(collect(new Response('test-key'), { ...requestInput(), stream: false })).rejects.toMatchObject({
        code: 'PROVIDER_RESPONSE_INVALID', status: 502, message: 'Provider sent invalid completion data.',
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

test.each(['data: [DONE]', `data: ${JSON.stringify({ choices: [{ delta: { content: 'Complete.' }, finish_reason: 'stop' }] })}`])(
    'accepts an explicit terminal frame without a final blank line: %s', async wire => {
        const events = await collect(new Response(wire));
        expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' });
    });

test.each(['', ': keepalive\n\n', 'data: {"choices":[{"delta":{"content":"Partial."}}]}\n\n'])(
    'transport EOF without a terminal marker fails closed: %j', async wire => {
        await expect(collect(new Response(wire))).rejects.toMatchObject({ code: 'PROVIDER_STREAM_INCOMPLETE' });
    });

test.each(['data: {broken}\n\n', 'data: {"choices":'])(
    'malformed data is not mistaken for a heartbeat: %j', async wire => {
        await expect(collect(new Response(wire))).rejects.toMatchObject({ code: 'PROVIDER_STREAM_INVALID' });
    });

test.each([true, false])('HTTP 200 provider errors are failures, not completions (stream=%s)', async stream => {
    const input = requestInput();
    input.stream = stream;
    const payload = { error: { message: 'Rejected test-key' } };
    const wire = stream ? `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n` : JSON.stringify(payload);
    await expect(collect(new Response(wire), input)).rejects.toMatchObject({
        code: 'PROVIDER_DISPATCH_FAILED', message: 'Rejected [redacted]',
    });
});

test('tool argument fragments are assembled only after explicit completion', async () => {
    const frames = [
        { choices: [{ delta: { reasoning_content: 'Thinking.', tool_calls: [
            { index: 0, id: 'call-1', function: { name: 'CreateAreaMap', arguments: '{"name":' } },
        ] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Hall"}' } }] }, finish_reason: 'tool_calls' }] },
    ];
    const events = await collect(new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
    expect(events).toContainEqual({ type: 'reasoning', text: 'Thinking.' });
    expect(events).toContainEqual({ type: 'tool_call', id: 'call-1', name: 'CreateAreaMap', arguments: '{"name":"Hall"}' });
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' });
});

test.each(Object.entries(PROVIDER_CHAT_URLS).flatMap(([provider, endpoint]) =>
    [false, true].map(stream => [provider, endpoint, stream])))(
    'supported %s endpoint (%s, stream=%s) preserves the immutable request contract', async (provider, endpoint, stream) => {
    const input = requestInput();
    input.profile = { provider, config: { model: 'test/model', stream,
        ...(provider === 'custom' ? { endpoint: 'https://custom.test/v1/chat/completions' } : {}),
        temperature: 0.3, max_tokens: 400, seed: 17, top_p: 0.8,
        ...(provider === 'openrouter' ? { provider: { order: ['test-provider'], allow_fallbacks: false },
            reasoning: { effort: 'medium', exclude: false } } : {}),
    } };
    input.tools = [{ type: 'function', function: { name: 'test_tool', parameters: { type: 'object' } } }];
    input.responseFormat = { type: 'json_object' };
    const original = JSON.stringify(input);
    let received;
    const dispatcher = createProviderDispatcher({ fetchImpl: async (url, init) => {
        received = { url, headers: init.headers, body: JSON.parse(init.body) };
        return stream
            ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] })}\n\n`)
            : Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] });
    } });
    const events = [];
    for await (const event of dispatcher.dispatch(input)) events.push(event);
    expect(received.url).toBe(endpoint || 'https://custom.test/v1/chat/completions');
    expect(received.headers.Authorization).toBe('Bearer test-key');
    expect(received.body).toMatchObject({ model: 'test/model', stream, messages: input.messages,
        temperature: 0.3, max_tokens: 400, seed: 17, top_p: 0.8,
        tools: input.tools, response_format: input.responseFormat });
    if (provider === 'openrouter') expect(received.body).toMatchObject({ provider: input.profile.config.provider,
        reasoning: { effort: 'medium', exclude: false } });
    expect(events).toEqual([{ type: 'delta', text: '{"ok":true}' }, { type: 'done', finishReason: 'stop' }]);
    const { publicRequest, ...unchanged } = input;
    expect(JSON.stringify(unchanged)).toBe(original);
    expect(JSON.stringify(publicRequest)).not.toContain('test-key');
});

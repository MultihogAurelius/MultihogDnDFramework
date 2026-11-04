import { expect, jest, test } from '@jest/globals';
import { measureProviderRequest, normalizeProviderUsage, sanitizeProviderFootprint, publicProviderAccounting } from '../src/multihog/provider-accounting.js';
import { buildProviderRequest, createProviderDispatcher } from '../src/multihog/provider-dispatch.js';
import { observeProviderUsage } from '../src/multihog/provider-usage-observer.js';

const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 30, image_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 10 } };
const input = () => ({ profile: { provider: 'openai', config: { model: 'test' } }, secrets: { apiKey: 'secret-value' },
    messages: [{ role: 'user', content: 'Hello 世界' }] });
const frame = payload => `data: ${JSON.stringify(payload)}\n\n`;
const stop = { choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] };
async function collect(response, options) {
    const events = [];
    for await (const event of createProviderDispatcher({ fetchImpl: async () => response }).dispatch({ ...input(), ...options })) events.push(event);
    return events;
}

test('final request footprint separates text, tool schemas, JSON envelope and media without retaining any payload', () => {
    const body = { model: 'test', stream: true, messages: [{ role: 'system', content: 'Hello 世界' },
        { role: 'user', content: [{ type: 'text', text: '<|endoftext|>' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(10000) } },
            { type: 'input_audio', input_audio: { data: 'secret-audio', format: 'wav' } },
            { type: 'video_url', video_url: 'secret-video' }, { type: 'file', file: { file_data: 'secret-file' } }] }],
    tools: [{ type: 'function', function: { name: 'secret_tool', parameters: { type: 'object' } } }], response_format: { type: 'json_object' } };
    const before = JSON.stringify(body), metrics = measureProviderRequest(body);
    expect(metrics.wireBytes).toBe(Buffer.byteLength(before));
    expect(metrics.media).toEqual({ image: 1, audio: 1, video: 1, file: 1, unknown: 0 });
    expect(metrics.text.utf8Bytes).toBe(Buffer.byteLength('Hello 世界<|endoftext|>'));
    expect(metrics.tools.count).toBe(1);
    expect(metrics.envelope.referenceTokens).toBeGreaterThan(0);
    expect(metrics.text.referenceTokens).toBeLessThan(30);
    expect(JSON.stringify(metrics)).not.toMatch(/secret|base64|Hello/);
    expect(JSON.stringify(body)).toBe(before);
    expect(sanitizeProviderFootprint({ ...metrics, secret: 'discard' })).toEqual(metrics);
    expect(sanitizeProviderFootprint({ ...metrics, wireBytes: -1 })).toBeNull();
});

test.each([null, {}, { ...usage, total_tokens: 121 }, { ...usage, prompt_tokens: '100' },
    { ...usage, completion_tokens: -1 }, { ...usage, total_tokens: Infinity }, { ...usage, total_tokens: Number.MAX_SAFE_INTEGER + 1 }])(
    'missing/malformed usage is never fabricated: %j', value => expect(normalizeProviderUsage(value)).toBeNull());

test('tool arguments and results have independent reference counts while old footprints remain readable', () => {
    const args = '{"target":"vault"}';
    const result = 'The vault opens.';
    const metrics = measureProviderRequest({ messages: [
        { role: 'assistant', tool_calls: [{ function: { name: 'unlock', arguments: args } }] },
        { role: 'tool', content: result },
    ] });
    expect(metrics.text.utf8Bytes).toBe(0);
    expect(metrics.toolArguments.utf8Bytes).toBe(Buffer.byteLength(args));
    expect(metrics.toolResults.utf8Bytes).toBe(Buffer.byteLength(result));
    expect(sanitizeProviderFootprint(metrics)).toEqual(metrics);
    expect(sanitizeProviderFootprint({ ...metrics, toolResults: null })).toBeNull();
    const { toolArguments, toolResults, ...oldMetrics } = metrics;
    expect(sanitizeProviderFootprint({ ...oldMetrics, version: 1 })).toEqual({ ...oldMetrics, version: 1 });
});

test('reported zero is valid, details are allowlisted and bounded, and public metrics drop payload fields', () => {
    expect(normalizeProviderUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }).totalTokens).toBe(0);
    const normalized = normalizeProviderUsage({ ...usage, prompt_tokens_details: { cached_tokens: 101, image_tokens: 40, secret: 'key' } });
    expect(normalized.inputDetails).toEqual({ image_tokens: 40 });
    const publicRows = publicProviderAccounting([{ requestId: 'request', status: 'completed', usageStatus: 'reported',
        usage: normalized, footprint: measureProviderRequest({ messages: [] }), secret: 'discard', body: 'discard' }]);
    expect(publicRows[0].usage).toEqual(normalized);
    expect(JSON.stringify(publicRows)).not.toContain('discard');
});

test('only documented OpenAI streaming requests opt into usage trailers', () => {
    const request = input();
    expect(buildProviderRequest(request).body.stream_options).toEqual({ include_usage: true });
    expect(buildProviderRequest({ ...request, stream: false }).body.stream_options).toBeUndefined();
    expect(buildProviderRequest({ ...request, profile: { ...request.profile, provider: 'openrouter' } }).body.stream_options).toBeUndefined();
});

test.each([true, false])('captures reported usage without adding output events (stream=%s)', async stream => {
    const records = [];
    const response = stream ? new Response(frame(stop) + frame({ choices: [], usage }) + 'data: [DONE]\n\n')
        : Response.json({ choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }], usage });
    expect(await collect(response, { stream, onAccounting: event => records.push(event) })).toEqual([
        { type: 'delta', text: 'Done.' }, { type: 'done', finishReason: 'stop' }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ phase: 'start', footprint: { version: 2 } });
    expect(records[1]).toMatchObject({ phase: 'finish', outcome: 'completed', usageStatus: 'reported', usage: normalizeProviderUsage(usage) });
    expect(records[0].requestId).toBe(records[1].requestId);
});

test('a hanging usage trailer cannot delay completion; its background reader is bounded and cancelled', async () => {
    let controller, cancelled = false;
    const records = [];
    const response = new Response(new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled = true; } }));
    controller.enqueue(new TextEncoder().encode(frame(stop)));
    let timeout;
    try {
        const result = await Promise.race([collect(response, { onAccounting: event => records.push(event) }),
            new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('foreground blocked by usage')), 300); })]);
        expect(result.at(-1).type).toBe('done');
        expect(records).toHaveLength(1);
        await new Promise(resolve => setTimeout(resolve, 800));
        expect(records[1]).toMatchObject({ outcome: 'completed', usage: null, usageStatus: 'missing' });
        expect(cancelled).toBe(true);
    } finally { clearTimeout(timeout); }
});

test('delayed usage is captured after foreground completion', async () => {
    let controller;
    const records = [];
    const response = new Response(new ReadableStream({ start(value) { controller = value; } }));
    controller.enqueue(new TextEncoder().encode(frame(stop)));
    await collect(response, { onAccounting: event => records.push(event) });
    controller.enqueue(new TextEncoder().encode(frame({ choices: [], usage }) + 'data: [DONE]\n\n'));
    controller.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(records[1].usage.totalTokens).toBe(120);
});

test('telemetry supports fragmented UTF-8 and cancellation without unhandled work', async () => {
    const records = [], bytes = new TextEncoder().encode(frame({ choices: [], usage }) + 'data: [DONE]\n\n');
    const observer = observeProviderUsage(new ReadableStream({ start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close();
    } }), event => records.push(event), { deadlineMs: 5 });
    observer.finish('cancelled');
    await new Response(observer.body).text();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(records).toEqual([{ outcome: 'cancelled', usage: normalizeProviderUsage(usage), usageStatus: 'reported' }]);
});

test('failed dispatch is accounted but invalid usage never fails a completed reply', async () => {
    const records = [];
    await expect(collect(new Response('bad', { status: 503 }), { onAccounting: event => records.push(event) })).rejects.toMatchObject({ code: 'PROVIDER_DISPATCH_FAILED' });
    expect(records.at(-1)).toMatchObject({ outcome: 'failed', usageStatus: 'missing' });
    records.length = 0;
    await collect(Response.json({ choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } }),
        { stream: false, onAccounting: event => records.push(event) });
    expect(records.at(-1)).toMatchObject({ outcome: 'completed', usageStatus: 'invalid', usage: null });
});

test('failed accounting preparation prevents provider spend', async () => {
    const fetchImpl = jest.fn();
    const dispatcher = createProviderDispatcher({ fetchImpl });
    const failure = new Error('storage unavailable');
    await expect((async () => { for await (const _ of dispatcher.dispatch({ ...input(), onAccounting() { throw failure; } })) { /* consume */ } })()).rejects.toBe(failure);
    expect(fetchImpl).not.toHaveBeenCalled();
});

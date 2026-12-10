import { expect, test } from '@jest/globals';
import { sanitizeProviderErrorBody } from '../src/multihog/provider-error-body.js';
import { createProviderDispatcher } from '../src/multihog/provider-dispatch.js';

const CF_PAGE = `<!DOCTYPE html>
<html lang="en-US"><head>
<title>electronhub.ai | 504: Gateway time-out</title>
<style>body{font-family:sans-serif}</style>
<script>window._cf_chl_opt={cRay:'abc'};</script>
</head><body>
<h1>Gateway time-out</h1>
<p>Error code 504</p>
<span class="cf-footer-item">Cloudflare Ray ID: <strong class="font-semibold">9f1e2d3c4b5a6978</strong></span>
<span class="cf-footer-separator"> • </span>
<span id="cf-footer-item-ip" class="cf-footer-item hidden sm:block">Your IP:
<button type="button" id="cf-footer-ip-reveal">Click to reveal</button>
<span class="hidden" id="cf-footer-ip">203.0.113.77</span></span>
</body></html>`;

test('Cloudflare 504 HTML collapses to a one-line summary without markup or IP', () => {
    const out = sanitizeProviderErrorBody(CF_PAGE, { status: 504, statusText: 'Gateway Timeout', contentType: 'text/html; charset=UTF-8' });
    expect(out).toContain('electronhub.ai | 504: Gateway time-out');
    expect(out).toContain('9f1e2d3c4b5a6978');
    expect(out).not.toMatch(/[<>]/);
    expect(out).not.toContain('203.0.113.77');
    expect(out).not.toMatch(/Your IP|script|font-family|_cf_chl/);
    expect(out).not.toContain('\n');
});

test('HTML is detected by content even without a content type', () => {
    const out = sanitizeProviderErrorBody('<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>', { status: 502 });
    expect(out).toContain('502 Bad Gateway');
    expect(out).not.toMatch(/[<>]/);
});

test('JSON provider errors are preserved', () => {
    const body = JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } });
    expect(sanitizeProviderErrorBody(body, { status: 401, contentType: 'application/json' })).toBe(body);
});

test('oversized JSON is truncated', () => {
    const out = sanitizeProviderErrorBody(JSON.stringify({ error: { message: 'x'.repeat(20000) } }), { status: 500 });
    expect(out.length).toBeLessThan(4100);
    expect(out.endsWith('… [truncated]')).toBe(true);
});

test('oversized plain text and malformed untitled HTML are truncated', () => {
    const text = sanitizeProviderErrorBody('word  \n'.repeat(5000), { status: 500, contentType: 'text/plain' });
    expect(text.length).toBeLessThanOrEqual(420);
    expect(text.endsWith('… [truncated]')).toBe(true);
    const html = sanitizeProviderErrorBody(`<div><p>${'broken '.repeat(5000)}<b`, { contentType: 'text/html' });
    expect(html.length).toBeLessThanOrEqual(420);
    expect(html).not.toMatch(/[<>]/);
});

test('dispatcher applies the sanitizer to failed upstream responses', async () => {
    const response = new Response(CF_PAGE, { status: 504, statusText: 'Gateway Timeout', headers: { 'content-type': 'text/html' } });
    const dispatcher = createProviderDispatcher({ fetchImpl: async () => response });
    const request = { profile: { provider: 'openai', config: { model: 'm' } }, secrets: { apiKey: 'k' }, messages: [{ role: 'user', content: 'hi' }] };
    const error = await dispatcher.dispatch(request).next().catch(e => e);
    expect(error).toMatchObject({ code: 'PROVIDER_DISPATCH_FAILED', status: 502 });
    expect(error.message).toContain('504: Gateway time-out');
    expect(error.message).not.toMatch(/[<>]|203\.0\.113\.77/);
});

async function collect(response) {
    const dispatcher = createProviderDispatcher({ fetchImpl: async () => response });
    const request = { profile: { provider: 'openai', config: { model: 'm', stream: true } }, secrets: { apiKey: 'k' }, stream: true, messages: [{ role: 'user', content: 'hi' }] };
    const events = [];
    for await (const event of dispatcher.dispatch(request)) events.push(event);
    return events;
}

test('SSE chunks accumulate into complete text', async () => {
    const wire = ['{"a":1}', 'x']
        .map(t => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('')
        + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`;
    const events = await collect(new Response(wire, { headers: { 'content-type': 'text/event-stream' } }));
    expect(events.filter(e => e.type === 'delta').map(e => e.text).join('')).toBe('{"a":1}x');
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' });
});

test('a plain JSON reply to a streaming request is parsed normally', async () => {
    const events = await collect(Response.json({ choices: [{ message: { content: 'whole' }, finish_reason: 'stop' }] }));
    expect(events.map(e => e.type)).toEqual(['delta', 'done']);
    expect(events[0].text).toBe('whole');
});

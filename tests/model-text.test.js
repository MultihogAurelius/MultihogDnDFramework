import { describe, expect, test } from '@jest/globals';
import { collectModelText } from '../src/multihog/model-text.js';

const request = { messages: [{ role: 'user', content: 'Context.' }] };
const provider = events => ({ async *dispatch() { yield* events; } });
describe('bounded completed model text', () => {
    test('collects fragmented JSON only after completion', async () => {
        expect(await collectModelText(provider([{ type: 'delta', text: '{"a":' }, { type: 'delta', text: '1}' },
            { type: 'done', finishReason: 'stop' }]), request, { errorPrefix: 'PASS' })).toBe('{"a":1}');
    });
    test.each(['length', 'max_tokens', 'content_filter'])('rejects otherwise parseable %s output', async finishReason => {
        await expect(collectModelText(provider([{ type: 'delta', text: '{"a":1}' }, { type: 'done', finishReason }]),
            request, { errorPrefix: 'PASS' })).rejects.toMatchObject({ code: 'PASS_INCOMPLETE' });
    });
    test('rejects a parseable response without a completion marker', async () => {
        await expect(collectModelText(provider([{ type: 'delta', text: '{"a":1}' }]), request,
            { errorPrefix: 'PASS' })).rejects.toMatchObject({ code: 'PASS_INCOMPLETE' });
    });
    test('caps UTF-8 output bytes, not code units', async () => {
        await expect(collectModelText(provider([{ type: 'delta', text: 'éé' }, { type: 'done' }]), request,
            { errorPrefix: 'PASS', maxOutputBytes: 3 })).rejects.toMatchObject({ code: 'PASS_RESPONSE_TOO_LARGE' });
    });
    test('rejects oversized structured context before provider dispatch', async () => {
        let sent = false;
        await expect(collectModelText({ async *dispatch() { sent = true; } }, { messages: [{ content: [{ text: 'oversized' }] }] },
            { errorPrefix: 'PASS', maxContextBytes: 5 })).rejects.toMatchObject({ code: 'PASS_CONTEXT_TOO_LARGE', status: 413 });
        expect(sent).toBe(false);
    });
    test.each([{ events: [] }, { events: [{ type: 'done' }] },
        { events: [{ type: 'tool_call', name: 'Unexpected' }, { type: 'done' }] }])
    ('rejects empty or unexpected tool output %#', async ({ events }) => {
        await expect(collectModelText(provider(events), request, { errorPrefix: 'PASS' })).rejects.toBeDefined();
    });
    test('aborting before dispatch or after a delta prevents promotion', async () => {
        const first = new AbortController(); first.abort(); let sent = false;
        await expect(collectModelText({ async *dispatch() { sent = true; } }, { ...request, signal: first.signal },
            { errorPrefix: 'PASS' })).rejects.toMatchObject({ name: 'AbortError' }); expect(sent).toBe(false);
        const second = new AbortController();
        await expect(collectModelText({ async *dispatch() { yield { type: 'delta', text: 'Partial' }; second.abort(); yield { type: 'done' }; } },
            { ...request, signal: second.signal }, { errorPrefix: 'PASS' })).rejects.toMatchObject({ name: 'AbortError' });
    });
});

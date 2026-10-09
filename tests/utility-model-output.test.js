import { describe, expect, test } from '@jest/globals';
import { collectUtilityOutput, MAX_UTILITY_OUTPUT_BYTES } from '../src/multihog/utility-model-output.js';

const provider = events => ({ async *dispatch() { yield* events; } });
const tool = { type: 'tool_call', id: 'call-1', name: 'lookup', arguments: '{"id":7}' };
const declared = { tools: [{ type: 'function', function: { name: 'lookup' } }] };

describe('bounded completed utility output', () => {
    test('retains completed prose and reasoning verbatim', async () => {
        expect(await collectUtilityOutput(provider([
            { type: 'delta', text: '{{user}}' }, { type: 'reasoning', text: 'thinking' }, { type: 'done' },
        ]), {})).toEqual({ content: '{{user}}', reasoning: 'thinking', toolCall: null, finishReason: 'stop' });
    });

    test('permits a declared completed tool-only turn', async () => {
        expect(await collectUtilityOutput(provider([tool, { type: 'done', finishReason: 'tool_calls' }]), declared))
            .toMatchObject({ content: '', toolCall: { id: 'call-1', name: 'lookup', rawArguments: '{"id":7}' } });
    });

    test.each([
        [{ type: 'delta', text: '{"valid":"but incomplete"}' }],
        [{ type: 'reasoning', text: 'thought only' }, { type: 'done' }],
        [{ type: 'done', finishReason: 'tool_calls' }],
        [tool, { type: 'done' }],
        [{ type: 'delta', text: 'result' }, { type: 'done' }, { type: 'delta', text: 'late' }],
        [{ type: 'delta', text: 123 }, { type: 'done' }],
        [{ type: 'error', message: 'failed' }, { type: 'done' }],
    ].map(events => [events]))('does not acknowledge malformed or unterminated output %j', async events => {
        await expect(collectUtilityOutput(provider(events), {})).rejects.toHaveProperty('code', expect.stringMatching(/^UTILITY_OUTPUT_/));
    });

    test.each(['length', 'max_tokens', 'content_filter', 'error', 'cancelled', 'aborted', 'unknown'])('rejects incomplete finish reason %s', async finishReason => {
        await expect(collectUtilityOutput(provider([{ type: 'delta', text: '{"valid":true}' }, { type: 'done', finishReason }]), {}))
            .rejects.toMatchObject({ code: 'UTILITY_OUTPUT_INCOMPLETE' });
    });

    test('rejects a second tool rather than silently discarding it', async () => {
        await expect(collectUtilityOutput(provider([tool, { ...tool, id: 'call-2' }, { type: 'done' }]), declared))
            .rejects.toMatchObject({ code: 'UTILITY_OUTPUT_INVALID_TOOL' });
    });

    test.each(['delta', 'reasoning'])('caps %s bytes before retaining oversized output', async type => {
        await expect(collectUtilityOutput(provider([{ type, text: 'é'.repeat(MAX_UTILITY_OUTPUT_BYTES / 2 + 1) }]), {}))
            .rejects.toMatchObject({ code: 'UTILITY_OUTPUT_TOO_LARGE' });
    });

    test('counts prose and reasoning against the same bound', async () => {
        await expect(collectUtilityOutput(provider([
            { type: 'reasoning', text: 'x'.repeat(MAX_UTILITY_OUTPUT_BYTES) }, { type: 'delta', text: 'x' },
        ]), {})).rejects.toMatchObject({ code: 'UTILITY_OUTPUT_TOO_LARGE' });
    });

    test('cancellation after the completion marker still prevents acknowledgement', async () => {
        const controller = new AbortController();
        const interrupted = { async *dispatch() {
            yield { type: 'delta', text: 'result' }; yield { type: 'done' }; controller.abort();
        } };
        await expect(collectUtilityOutput(interrupted, { signal: controller.signal })).rejects.toHaveProperty('name', 'AbortError');
    });
});

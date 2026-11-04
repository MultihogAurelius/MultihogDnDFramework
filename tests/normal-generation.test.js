import { expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { submitNormalGeneration } from '../public/scripts/multihog/normal-generation.js';

const identity = { state: 'loaded', chatId: 'chat-a' };
test('normal input dispatches through the server without mutating the transcript', () => {
    const messages = [], submit = jest.fn();
    submitNormalGeneration({ messages, identity, submit, text: 'Hello.' });
    expect(submit).toHaveBeenCalledWith({ source: 'generate:normal', text: 'Hello.' });
    expect(messages).toEqual([]);
});
test.each([{ messages: [] }, { messages: [{ message_id: 'assistant-a', mes: 'Committed.' }] },
    { messages: [{ message_id: 'user-a', is_user: true }] }])(
    'empty send captures its target without a fake user row: %j', ({ messages }) => {
        const submit = jest.fn();
        submitNormalGeneration({ messages, identity, submit });
        expect(submit).toHaveBeenCalledWith({ source: 'generate:normal', mode: 'reply', targetMessageId: messages.at(-1)?.message_id ?? null });
    });
test('failed load, uncommitted target and unsupported options cannot dispatch', () => {
    const submit = jest.fn();
    for (const override of [{ identity: { state: 'failed' } }, { messages: [{ mes: 'Draft' }] }, { options: { force_chid: 12 } }]) {
        expect(() => submitNormalGeneration({ messages: [], identity, submit, ...override })).toThrow();
    }
    expect(submit).not.toHaveBeenCalled();
});
test('an attachment-only send creates an append intent', () => {
    const submit = jest.fn();
    submitNormalGeneration({ messages: [], identity, submit, hasAttachments: true, source: 'send' });
    expect(submit).toHaveBeenCalledWith({ source: 'send', text: '' });
});
test('direct normal Generate is intercepted before browser prompt construction', () => {
    const source = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
    const start = source.indexOf('export async function Generate(');
    expect(source.indexOf('return submitNormalGeneration(', start)).toBeLessThan(source.indexOf("console.log('Generate entered')", start));
    expect(source).toContain("export async function Generate(type = 'normal'");
    expect(source).toContain("['regenerate', 'continue', 'swipe'].includes(type)");
    expect(source).toContain('Browser-owned foreground generation recursion is retired.');
    const browserBody = source.slice(source.indexOf("console.log('Generate entered')", start), source.indexOf('//MARK: Generate() ends', start));
    expect(browserBody).not.toMatch(/\b(?:saveReply|saveChatConditional|sendMessageAsUser|deleteLastMessage|sendStreamingRequest)\(/);
    expect(source).not.toContain('class StreamingProcessor');
});
test('swipe display and eligibility queries cannot fabricate persisted historical edits', () => {
    const core = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
    for (const [start, end] of [['export async function updateSwipeCounter(', 'export function isSwipingAllowed('],
        ['export function isMessageSwipeable(', 'export function getOverswipeBehavior(']]) {
        const body = core.slice(core.indexOf(start), core.indexOf(end));
        expect(body).not.toContain('ensureSwipes(');
        expect(body).not.toContain('syncMesToSwipe(');
    }
    const picker = fs.readFileSync(new URL('../public/scripts/swipe-picker.js', import.meta.url), 'utf8');
    expect(picker.slice(picker.indexOf('export function canOpenSwipePickerForMessage('),
        picker.indexOf('export function canJumpToSwipeForMessage('))).not.toContain('ensureSwipes(');
});

test('native quiet dispatch binds its request signal and dry-run stops before dispatch', () => {
    const core = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
    const body = core.slice(core.indexOf('export async function Generate('), core.indexOf('//MARK: Generate() ends'));
    const dispatch = body.indexOf('await sendGenerationRequest(type, generate_data, { jsonSchema, signal: requestSignal })');
    expect(dispatch).toBeGreaterThan(0);
    expect(body.slice(0, dispatch)).toMatch(/if \(dryRun\) \{\s*return Promise\.resolve\(\);/);
    expect(body).toContain('AbortSignal.any([signal, abortController.signal])');
    const request = core.slice(core.indexOf('export async function sendGenerationRequest('), core.indexOf('export async function sendStreamingRequest('));
    expect(request).toContain('const signal = options.signal ?? abortController?.signal;');
    expect(request).not.toContain('abortController.signal');
});

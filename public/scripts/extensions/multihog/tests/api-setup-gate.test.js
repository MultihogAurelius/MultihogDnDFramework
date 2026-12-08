import { afterEach, describe, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({ mainApi: '', completion: {} }));
vi.mock('../../../../script.js', () => ({ get main_api() { return native.mainApi; } }));
vi.mock('../../../openai.js', () => ({ get oai_settings() { return native.completion; } }));
import {
    CHAT_COMPLETION_API,
    RECOMMENDED_OUTPUT_LENGTH,
    applyRecommendedApiSettings,
    buildOverlayHtml,
    describeMainApi,
    getApiSetupStatuses,
    getSillyTavernMainApi,
    isChatCompletionApi,
    isFunctionCallingEnabled,
    isMaxContextUnlocked,
    isOutputLengthRecommended,
    shouldShowApiSetupGate,
} from '../src/ui/api-setup-gate.js';

describe('API setup checklist', () => {
    afterEach(() => {
        native.mainApi = '';
        native.completion = {};
    });

    it('treats only openai as Chat Completion', () => {
        expect(isChatCompletionApi('openai')).toBe(true);
        expect(isChatCompletionApi('textgenerationwebui')).toBe(false);
        expect(isChatCompletionApi('kobold')).toBe(false);
        expect(isChatCompletionApi('koboldhorde')).toBe(false);
        expect(isChatCompletionApi('novel')).toBe(false);
        expect(CHAT_COMPLETION_API).toBe('openai');
    });

    it('labels Text Completion vs Chat Completion for the overlay', () => {
        expect(describeMainApi('openai')).toBe('Chat Completion');
        expect(describeMainApi('textgenerationwebui')).toBe('Text Completion');
        expect(describeMainApi('')).toBe('not set');
    });

    it('reads the live API from core state', () => {
        native.mainApi = 'textgenerationwebui';
        expect(getSillyTavernMainApi()).toBe('textgenerationwebui');
        expect(isChatCompletionApi()).toBe(false);
        native.mainApi = 'openai';
        expect(isChatCompletionApi()).toBe(true);
    });

    it('reads function calling, unlocked context, and output length from Chat Completion settings', () => {
        const ready = {
            function_calling: true,
            max_context_unlocked: true,
            openai_max_tokens: RECOMMENDED_OUTPUT_LENGTH,
            openai_max_context: RECOMMENDED_OUTPUT_LENGTH + 16384,
        };
        expect(isFunctionCallingEnabled(ready)).toBe(true);
        expect(isMaxContextUnlocked(ready)).toBe(true);
        expect(isOutputLengthRecommended(ready)).toBe(true);

        const stale = {
            function_calling: false,
            max_context_unlocked: false,
            openai_max_tokens: 300,
        };
        expect(isFunctionCallingEnabled(stale)).toBe(false);
        expect(isMaxContextUnlocked(stale)).toBe(false);
        expect(isOutputLengthRecommended(stale)).toBe(false);
        expect(isOutputLengthRecommended({ openai_max_tokens: 99999 })).toBe(false);
        expect(isOutputLengthRecommended({ openai_max_tokens: 128000, openai_max_context: 144383 })).toBe(false);
        expect(isOutputLengthRecommended({ openai_max_tokens: 128000, openai_max_context: 144384 })).toBe(true);
    });

    it('sets enough context for the recommended output and preserves a larger context window', () => {
        native.completion = { openai_max_context: 8192, openai_max_tokens: 4096 };
        expect(applyRecommendedApiSettings().outputLength).toBe(true);
        expect(native.completion.openai_max_context).toBe(RECOMMENDED_OUTPUT_LENGTH + 16384);
        native.completion.openai_max_context = 200000;
        expect(applyRecommendedApiSettings().outputLength).toBe(true);
        expect(native.completion.openai_max_context).toBe(200000);
    });

    it('collects all four live statuses independently', () => {
        native.mainApi = 'openai';
        native.completion = {
            function_calling: false,
            max_context_unlocked: true,
            openai_max_tokens: 4096,
        };
        expect(getApiSetupStatuses()).toEqual({
            chatCompletion: true,
            functionCalling: false,
            maxContextUnlocked: true,
            outputLength: false,
        });
    });

    it('is a first-run checklist, not a hard gate on Chat Completion', () => {
        expect(shouldShowApiSetupGate(false)).toBe(true);
        expect(shouldShowApiSetupGate(true)).toBe(false);
        expect(RECOMMENDED_OUTPUT_LENGTH).toBe(100000);
    });

    it('keeps Continue enabled and renders the Anti-Museum Tour copy', () => {
        const html = buildOverlayHtml({
            chatCompletion: false,
            functionCalling: false,
            maxContextUnlocked: false,
            outputLength: false,
        });
        expect(html).toContain('id="rt-api-setup-continue"');
        expect(html).not.toMatch(/id="rt-api-setup-continue"[^>]*disabled/);
        expect(html).toContain('Anti-Museum Tour');
        expect(html).toContain('People get JSON syntax errors and other stuff, and it turns out it&apos;s because ST makes its maximum output length far too low by default.');
        expect(html).toContain('Chat Completion is enabled');
        expect(html).toContain('Text Completion is a legacy API that was relevant before ChatGPT came out. Do not use it.');
        expect(html).toContain('Function calling is enabled');
        expect(html).toContain('This is crucial to use the more effective version of tools in Multihog D&amp;D, though there is a &quot;MacGyver&quot; path available if you absolutely can\'t use tools.');
        expect(html).toContain('Maximum context size is unlimited');
        expect(html).toContain('There is no reason to limit this today, and in fact there are reasons not to.');
        expect(html).toContain('Imposing an artificial context limit does nothing but destroy your cache hits, which means you pay more.');
        expect(html).toContain('Output length is at least 100,000 with 16,384 tokens left for prompts and history');
        expect(html).toContain('truncating the JSON and giving a schema/syntax error.');
        expect(html).toContain('The result is that my extension throws an error and looks broken. However, this is just another bad default.');
        expect(html).toContain('href="https://github.com/Lodactio/Extension-Summaryception"');
        expect(html).toContain('>summarizer</a>');
        expect(html).toContain('id="rt-api-setup-gm-name"');
        expect(html).toContain('value="Game Master"');
        expect(html).toContain('id="rt-api-setup-create-gm"');
        expect(html).toContain('Multihog doesn&apos;t use a one-on-one chat format but uses a format written like a book, that seamlessly allows for multiple characters. The messages are attributed to a narrator, not a single character.');
        expect(html.match(/type="checkbox"/g)?.length).toBe(4);
        expect(html).not.toContain('These live checkmarks reflect your current SillyTavern settings');
    });
});

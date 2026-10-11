import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { COMPLETION_MODEL_FIELDS, readCompletionModel } from '../public/scripts/multihog/completion-model.js';
import { buildGenerationProfileDraft } from '../public/scripts/generation-client.js';

describe('pure committed completion-model selection', () => {
    test('core completion and durable profile capture share one exhaustive model-field registry', () => {
        const source = readFileSync(new URL('../public/scripts/openai.js', import.meta.url), 'utf8');
        const sources = source.slice(source.indexOf('export const chat_completion_sources = {'));
        const registered = [...sources.slice(0, sources.indexOf('};')).matchAll(/:\s*'([^']+)'/g)].map(match => match[1]);
        expect(Object.keys(COMPLETION_MODEL_FIELDS).sort()).toEqual(registered.sort());
        const getter = source.slice(source.indexOf('export function getChatCompletionModel'), source.indexOf('function getOpenRouterModelTemplate'));
        expect(getter).toContain('return readCompletionModel(settings)');
        expect(getter).not.toContain('switch (source)');
    });
    test.each(Object.entries(COMPLETION_MODEL_FIELDS))('%s selects only its owning field', (source, field) => {
        const settings = { chat_completion_source: source, openai_model: 'wrong-openai', custom_model: 'wrong-custom', [field]: 'selected-model' };
        expect(readCompletionModel(settings)).toBe('selected-model');
        expect(readCompletionModel({ chat_completion_source: source })).toBe('');
    });
    test('website routing, unknown sources and malformed model values never become concrete model IDs', () => {
        expect(readCompletionModel({ chat_completion_source: 'openrouter', openrouter_model: 'OR_Website' })).toBeNull();
        expect(readCompletionModel({ chat_completion_source: 'unknown', openai_model: 'wrong' })).toBe('');
        expect(readCompletionModel({ chat_completion_source: 'constructor', constructor: 'wrong' })).toBe('');
        expect(readCompletionModel({ chat_completion_source: 'groq', groq_model: {} })).toBe('');
    });
    test.each(['openrouter', 'groq', 'deepseek', 'xai', 'siliconflow', 'moonshot'])('native %s snapshots preserve its actual selected model', source => {
        const settings = { chat_completion_source: source, openai_model: 'wrong-openai', custom_model: 'wrong-custom',
            [COMPLETION_MODEL_FIELDS[source]]: 'actual-model' };
        const before = structuredClone(settings);
        const profile = buildGenerationProfileDraft({ mainApi: 'openai', oai_settings: settings });
        expect(profile).toMatchObject({ provider: source, config: { model: 'actual-model' } });
        expect(settings).toEqual(before);
    });
    test('explicit frozen model overrides win, but an unavailable native model cannot borrow another source', () => {
        expect(buildGenerationProfileDraft({ model: 'explicit', oai_settings: { chat_completion_source: 'groq', groq_model: 'native' } }).config.model).toBe('explicit');
        expect(buildGenerationProfileDraft({ oai_settings: { chat_completion_source: 'groq', openai_model: 'wrong' } })).toBeNull();
        expect(buildGenerationProfileDraft({ oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'OR_Website', openai_model: 'wrong' } })).toBeNull();
    });
});

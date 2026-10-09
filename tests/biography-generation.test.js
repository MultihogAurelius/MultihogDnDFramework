import { describe, expect, test } from '@jest/globals';
import { parseGeneratedBiography, validateBiographyIntent } from '../src/multihog/biography-generation.js';

describe('biography result and intent contracts', () => {
    const intent = { kind: 'persona-biography', name: 'Sera', wordCount: 150 };
    test('accepts bounded typed persona options', () => {
        expect(() => validateBiographyIntent(intent)).not.toThrow();
    });
    test.each([{ wordCount: 0 }, { wordCount: 'same' }, { lookback: 1001 }, { transcript: 'forged' }, { name: '\n' }])('rejects forged or unbounded options %j', extra => {
        expect(() => validateBiographyIntent({ ...intent, ...extra })).toThrow(expect.objectContaining({ code: 'INVALID_BIOGRAPHY_INTENT' }));
    });
    const policy = { sectionHeaders: ['Personality', 'Body'] };
    test('keeps validated prose unchanged, including inline section bodies', () => {
        expect(parseGeneratedBiography('Personality: Brave.\n\nBody:\nTall.', policy)).toBe('Personality: Brave.\n\nBody:\nTall.');
    });
    test.each(['Personality:\nBrave.', 'Body: Tall.\nPersonality: Brave.', 'Personality:\n\nBody: Tall.', 'Personality: {{user}}\nBody: Tall.', '```Personality: Brave.\nBody: Tall.```', 'Personality: Brave.\nOther: More.\nBody: Tall.'])('rejects incomplete or malformed biography %s', value => {
        expect(() => parseGeneratedBiography(value, policy)).toThrow(expect.objectContaining({ code: 'INVALID_BIOGRAPHY_OUTPUT' }));
    });
    test('minimal transcription requires the explicit heading and resolved character macros', () => {
        expect(parseGeneratedBiography('Personality:\nSera is brave.', { minimal: true })).toBe('Personality:\nSera is brave.');
        expect(() => parseGeneratedBiography('Personality:\n{{char}} is brave.', { minimal: true })).toThrow();
        expect(() => parseGeneratedBiography('Brave.', { minimal: true })).toThrow();
    });
    test('editing preserves an existing unstructured card without imposing factory sections', () => {
        expect(parseGeneratedBiography('Sera is patient.\nShe remembers the river.', { edited: true })).toBe('Sera is patient.\nShe remembers the river.');
        expect(() => parseGeneratedBiography('Sera is {{user}}.', { edited: true })).toThrow();
        expect(() => parseGeneratedBiography('```Sera is patient.```', { edited: true })).toThrow();
    });
});

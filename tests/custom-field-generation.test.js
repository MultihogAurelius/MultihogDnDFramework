import { describe, expect, test } from '@jest/globals';
import { buildCustomFieldGenerationPayload, parseGeneratedCustomField, validateCustomFieldIntent } from '../src/multihog/custom-field-generation.js';

const field = { tag: 'CORRUPTION', label: 'Corruption', icon: '🩸',
    prompt: 'Track evil acts.\nFORMAT:\nCorruption: ((BAR)) value/100\nEXAMPLE:\nCorruption: ((BAR)) 20/100',
    template: 'Corruption: ((BAR)) 20/100' };

describe('server-owned custom field contract', () => {
    test('composes committed custom instructions, Main, reserved disabled tags and literal user macros', () => {
        const settings = { modules: { CHARACTER: false }, customFields: [{ ...field, enabled: true }] };
        const before = structuredClone(settings);
        const payload = buildCustomFieldGenerationPayload({ kind: 'custom-field', description: 'Track {{user}} courage.' }, settings, 'Custom Main');
        expect(payload.messages[0].content).toContain('CHARACTER');
        expect(payload.messages[1].content).toContain('Custom Main');
        expect(payload.messages[1].content).toContain(field.prompt);
        expect(payload.messages[1].content).toContain('{{user}}');
        expect(payload.policy).toMatchObject({ reservedTags: expect.arrayContaining(['CORRUPTION']), resultContract: 'custom-field-v1' });
        expect(settings).toEqual(before);
    });

    test.each([null, { kind: 'custom-field', description: '' }, { kind: 'custom-field', description: 'x', prompt: 'forged' },
        { kind: 'custom-field', description: 'x'.repeat(8001) }])('rejects invalid/forged intent %j', intent => {
        expect(() => validateCustomFieldIntent(intent)).toThrow(expect.objectContaining({ code: 'INVALID_CUSTOM_FIELD_INTENT' }));
    });

    test('accepts a complete field without changing its immutable proposed tag', () => {
        expect(parseGeneratedCustomField('```json\n' + JSON.stringify(field) + '\n```', ['HEALTH'])).toEqual(field);
        expect(parseGeneratedCustomField(JSON.stringify({ ...field, icon: '🇫🇮', template: 'Status: ((PILLPINK)) Tainted' }))).toMatchObject({ icon: '🇫🇮' });
        expect(parseGeneratedCustomField(JSON.stringify({ ...field, template: 'Corruption: ((BARREL - #112233 #445566)) -20/100' }))).toHaveProperty('tag', 'CORRUPTION');
    });

    test.each([
        { tag: 'corruption' }, { tag: 'HEALTH' }, { label: 'Bad * emphasis' }, { icon: '🩸🩸' }, { icon: 'x' },
        { prompt: 'Missing layout' }, { template: 'Plain text' }, { template: '((UNKNOWN)) 50' },
        { extra: true }, { template: 'x'.repeat(16001) },
    ])('rejects malformed/conflicting output %j', change => {
        expect(() => parseGeneratedCustomField(JSON.stringify({ ...field, ...change }), ['HEALTH']))
            .toThrow(expect.objectContaining({ code: 'INVALID_CUSTOM_FIELD_OUTPUT' }));
    });
});

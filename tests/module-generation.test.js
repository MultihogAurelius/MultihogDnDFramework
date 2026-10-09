import { describe, expect, test } from '@jest/globals';
import { buildModuleEditPayload, parseGeneratedStockPrompt, validateModuleEditIntent } from '../src/multihog/module-generation.js';
import { parseGeneratedCustomField } from '../src/multihog/custom-field-generation.js';

const field = { tag: '99TRUST', label: 'Trust', icon: '🤝', prompt: 'Preserve **these mechanics** exactly.', template: 'Trust: ((BARREL)) -20/100' };
describe('authoritative module edit intents', () => {
    test('retains explicit draft and immutable existing custom target without rewriting unrelated format', () => {
        const values = { customFields: [field, { ...field, tag: 'OTHER' }] };
        const before = structuredClone(values);
        const payload = buildModuleEditPayload({ kind: 'custom-module-edit', target: field.tag, description: 'Improve the label.',
            draft: { ...field, label: 'Unsaved draft label' } }, values, 'Committed Main');
        expect(payload.messages[1].content).toContain('Unsaved draft label');
        expect(payload.messages[1].content).toContain('Committed Main');
        expect(payload.policy).toMatchObject({ targetTag: field.tag, reservedTags: expect.arrayContaining(['OTHER', 'TIME']) });
        expect(payload.policy.reservedTags).not.toContain(field.tag);
        expect(parseGeneratedCustomField(JSON.stringify(field), payload.policy.reservedTags, { editingTag: field.tag })).toEqual(field);
        expect(() => parseGeneratedCustomField(JSON.stringify({ ...field, tag: 'RENAMED' }), [], { editingTag: field.tag })).toThrow();
        expect(values).toEqual(before);
    });
    test('stock edits use committed campaign prompt unless an explicit draft is supplied', () => {
        const intent = { kind: 'stock-module-edit', target: 'time_24h', description: 'Clarify rests.' };
        const values = { stockPrompts: { time_24h: 'Campaign time instructions.' } };
        expect(buildModuleEditPayload(intent, values, 'Main').messages[1].content).toContain('Campaign time instructions.');
        expect(buildModuleEditPayload({ ...intent, draft: 'Unsaved user draft {{user}}' }, values, 'Main').messages[1].content).toContain('Unsaved user draft {{user}}');
    });
    test.each([
        { kind: 'custom-module-edit', target: 'TIME', description: 'Edit' },
        { kind: 'custom-module-edit', target: 'TRUST', description: 'Edit', draft: { tag: 'OTHER' } },
        { kind: 'custom-module-edit', target: 'TRUST', description: 'Edit', draft: { scope: 'global' } },
        { kind: 'stock-module-edit', target: '../main', description: 'Edit' },
        { kind: 'stock-module-edit', target: 'time', description: 'Edit', draft: 'x'.repeat(32001) },
        { kind: 'stock-module-edit', target: 'time', description: 'Edit', messages: [] },
    ])('rejects forged or unbounded edit intent %j', intent => {
        expect(() => validateModuleEditIntent(intent)).toThrow(expect.objectContaining({ code: 'INVALID_MODULE_EDIT_INTENT' }));
    });
    test('does not invent a missing custom module or pick an ambiguous duplicate', () => {
        const intent = { kind: 'custom-module-edit', target: '99TRUST', description: 'Edit' };
        for (const customFields of [[], [field, field]]) expect(() => buildModuleEditPayload(intent, { customFields }, ''))
            .toThrow(expect.objectContaining({ code: 'MODULE_TARGET_NOT_FOUND' }));
    });
    test.each(['', '```text\nInstructions\n```', '<script>bad</script>', 'x'.repeat(32001), '\0bad'])('rejects invalid stock output %j', output => {
        expect(() => parseGeneratedStockPrompt(output)).toThrow(expect.objectContaining({ code: 'INVALID_STOCK_MODULE_OUTPUT' }));
    });
    test('preserves literal macros and supported instruction markup without cleanup guessing', () => {
        expect(parseGeneratedStockPrompt('  Track {{user}} **literally**.\nFORMAT: state  ')).toBe('Track {{user}} **literally**.\nFORMAT: state');
    });
});

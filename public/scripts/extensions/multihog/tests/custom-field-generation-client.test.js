import './renderer-fixture.js';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
vi.mock('../portrait-storage.js', () => ({ lookupCustomPortraitSrc: () => '' }));
import { generateCustomField } from '../../../multihog/custom-field-generation-client.js';
import { renderCustomFieldPreview } from '../renderer.js';

describe('first-party Custom Field Creator', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        services.profile.mockResolvedValue({ id: 'field-profile', revision: 7 });
        services.run.mockResolvedValue({ output: { field: { tag: 'COURAGE' } } });
    });
    it('sends only description and inspected identity, not a browser prompt/catalog', async () => {
        await expect(generateCustomField({ description: 'Courage', view: { revision: 9, value: { customFields: [{ private: true }] } } }))
            .resolves.toEqual({ tag: 'COURAGE' });
        const request = services.run.mock.calls[0][0];
        expect(request).toMatchObject({ callerId: 'custom-field-ai', scope: 'global', expectedGlobalRevision: 9,
            profileId: 'field-profile', expectedProfileRevision: 7, intent: { kind: 'custom-field', description: 'Courage' } });
        expect(request).not.toHaveProperty('messages');
        expect(request).not.toHaveProperty('policy');
        expect(request).not.toHaveProperty('customFields');
    });
    it('cannot preview an unvalidated generic model string', async () => {
        services.run.mockResolvedValueOnce({ output: { content: '{"tag":"COURAGE"}' } });
        await expect(generateCustomField({ description: 'Courage', view: { revision: 0, value: {} } })).rejects.toThrow('validated custom field');
    });
    it('renders a detached escaped draft with real markers and no ghost field', () => {
        const field = { tag: 'COURAGE', icon: '🦁', label: '<script>bad</script>', template: 'Courage: ((BAR)) 20/100' };
        const before = structuredClone(field);
        const html = renderCustomFieldPreview(field);
        expect(html).toContain('rt-hp-bar');
        expect(html).not.toContain('<script>');
        expect(field).toEqual(before);
    });
    it('approval submits an atomic intent with captured context, without whole-catalog mutation', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const handler = source.slice(source.indexOf("$('#rpg_tracker_add_custom_field_ai').on"), source.indexOf("$('#rpg_tracker_export_all_modules')"));
        expect(handler).toContain('generateCustomField({ description, view, context: editorContext })');
        expect(handler).toContain('approveCustomFieldValue(parsed, { context: editorContext })');
        expect(handler).toContain('editorContext.viewSignal = getChatViewSignal()');
        expect(handler).not.toContain('commitGlobalValues({ customFields:');
        const closingBody = handler.match(/onClosing: popup => \{([\s\S]*?)\n\s*\},/)?.[1];
        expect(closingBody).toBeTruthy();
        const close = new Function('popup', `let description; ${closingBody}`);
        expect(close({ content: { querySelector: () => ({ value: 'Courage' }) } })).toBe(true);
        for (const retired of ['getSettings(', 'sendStateRequest(', 'setTimeout(', 'settings.customFields', 'Date.now(']) expect(handler).not.toContain(retired);
    });
});

import { expect, test } from '@jest/globals';
import { applyCartridgeLoad, validateCartridgeLoad } from '../src/multihog/cartridge-load.js';
import { resolvePromptSettings } from '../public/scripts/multihog/managed-main.js';
import { getFactoryCartridgePayload, CARTRIDGE_PAYLOAD_GROUPS } from '../public/scripts/extensions/multihog/src/state/factory-and-diff.js';

test('all shipped cartridge groups remain loadable without modifying stored payloads', () => {
    const payload = getFactoryCartridgePayload(), before = structuredClone(payload);
    const settings = resolvePromptSettings({});
    const result = applyCartridgeLoad(settings, { payload }, CARTRIDGE_PAYLOAD_GROUPS.map(group => group.id));
    expect(payload).toEqual(before);
    expect(result.keys).toContain('setup');
    expect(settings.setup.version).toBe(4);
    expect(settings.cyoaConfig.buttonColor).toBeUndefined();
    expect(settings.cyoaVisualConfig.buttonColor).toBeDefined();
});

test('nested sparse overrides recover all omitted factory values without rewriting stored data', () => {
    const settings = resolvePromptSettings({}), payload = { cyoaConfig: { buttonColor: '#123456' } }, before = structuredClone(payload);
    applyCartridgeLoad(settings, { payload }, ['cyoa']);
    expect(settings.cyoaVisualConfig.buttonColor).toBe('#123456');
    expect(settings.cyoaVisualConfig.buttonOpacity).toBeDefined();
    expect(Object.keys(settings.cyoaConfig).length).toBeGreaterThan(1);
    expect(payload).toEqual(before);
});

test('unknown, duplicate groups and incoming snapshots fail closed', () => {
    const base = { cartridgeId: 'stored', groups: ['cyoa'] };
    expect(() => validateCartridgeLoad(base)).not.toThrow();
    for (const input of [{ ...base, payload: {} }, { ...base, groups: [] }, { ...base, groups: ['cyoa', 'cyoa'] }, { ...base, groups: ['fake'] }]) {
        expect(() => validateCartridgeLoad(input)).toThrow();
    }
});

test('stored credentials, unknown keys and wrong field shapes cannot become configuration', () => {
    for (const payload of [{ openaiKey: 'secret' }, { unsupported: true }, { syspromptModules: [] }, { customFields: {} }]) {
        expect(() => applyCartridgeLoad(resolvePromptSettings({}), { payload }, ['stateTracker', 'gameSystems'])).toThrow();
    }
});

test('duplicate or unidentified catalog entries cannot replace committed definitions', () => {
    const field = { id: '498568fa-28bd-480a-a60b-b10d109d899c', tag: 'COURAGE', scope: 'chat', enabled: true };
    for (const customFields of [[{ ...field, id: 'timestamp' }], [field, field], [field, { ...field, id: '633cfbd5-6647-4824-bf3c-bdb538ca66fd' }]]) {
        expect(() => applyCartridgeLoad(resolvePromptSettings({}), { payload: { customFields } }, ['gameSystems'])).toThrow();
    }
});

test('saved timestamp IDs load as stable UUIDs with linked sections and activation intact', () => {
    const snippetId = '1700000000000', systemId = '1700000000001';
    const existingId = '498568fa-28bd-480a-a60b-b10d109d899c';
    const stored = { payload: {
        customSyspromptLibrary: [{ id: snippetId, scope: 'chat', enabled: true, content: '<custom>Rules</custom>' },
            { id: existingId, scope: 'global', enabled: false }],
        syspromptSectionOrder: [`lib:${snippetId}`, `lib:${existingId}`],
        gameSystems: [{ id: systemId, scope: 'chat', enabled: true, syspromptLibraryId: snippetId }],
    } };
    const original = structuredClone(stored);
    const settings = resolvePromptSettings({});
    applyCartridgeLoad(settings, stored, ['stateTracker']);
    const normalizedId = settings.syspromptSnippetDatabase[0].id;
    expect(normalizedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(settings.syspromptSnippetDatabase[1].id).toBe(existingId);
    expect(settings.syspromptSectionOrder).toEqual([`lib:${normalizedId}`, `lib:${existingId}`]);
    expect(settings.setup.syspromptSnippetStates[normalizedId]).toBe(true);
    applyCartridgeLoad(settings, stored, ['gameSystems']);
    expect(settings.gameSystemDatabase[0].syspromptLibraryId).toBe(normalizedId);
    const repeated = resolvePromptSettings({});
    applyCartridgeLoad(repeated, stored, ['stateTracker', 'gameSystems']);
    expect(repeated.syspromptSnippetDatabase).toEqual(settings.syspromptSnippetDatabase);
    expect(repeated.gameSystemDatabase).toEqual(settings.gameSystemDatabase);
    expect(stored).toEqual(original);
});

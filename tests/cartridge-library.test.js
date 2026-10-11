import { expect, test } from '@jest/globals';
import { applyCartridgeOperation, validateCartridgeOperation } from '../src/multihog/cartridge-library.js';
import { resolvePromptSettings } from '../public/scripts/multihog/managed-main.js';

const op = { type: 'create', metadata: { name: 'Rules', description: '', icon: 'G' } };
test('cartridge snapshots and metadata edits preserve their sources and allocate UUIDs', () => {
    const settings = resolvePromptSettings({ systemPromptTemplate: 'Custom' }), before = structuredClone(settings);
    const created = applyCartridgeOperation([], settings, op, 1);
    expect(settings).toEqual(before); expect(created.cartridge.id).toMatch(/^[0-9a-f-]{36}$/);
    const library = structuredClone(created.library);
    const renamed = applyCartridgeOperation(library, settings, { type: 'metadata', cartridgeId: created.cartridgeId,
        metadata: { name: 'Renamed', description: 'D', icon: 'R' } }, 2);
    expect(library).toEqual(created.library); expect(renamed.cartridge.payload).toEqual(created.cartridge.payload);
    expect(renamed.cartridgeId).toBe(created.cartridgeId);
});
test('limits reject extra items and oversized retained payloads without mutating the library', () => {
    const settings = resolvePromptSettings({}), library = Array.from({ length: 32 }, (_, n) => ({ id: String(n), name: String(n), payload: {} }));
    expect(() => applyCartridgeOperation(library, settings, op, 1)).toThrow('limits'); expect(library).toHaveLength(32);
    const huge = { ...settings, systemPromptTemplate: 'x'.repeat(2 * 1024 * 1024) };
    expect(() => applyCartridgeOperation([], huge, op, 1)).toThrow('limits');
});
test('only typed metadata/source/import operations are accepted', () => {
    expect(() => validateCartridgeOperation({ operation: op })).not.toThrow();
    for (const input of [{ operation: { ...op, payload: {} } }, { operation: op, library: [] },
        { operation: { type: 'delete', cartridgeId: '__stock__' } }, { operation: { type: 'create', metadata: { name: 'Only name' } } }]) {
        expect(() => validateCartridgeOperation(input)).toThrow();
    }
});

test('import remaps linked bundle/snippet identities and order without changing source input', () => {
    const snippetId = 'b8cd13d9-25a9-443a-aa02-8fac4b51d33c', bundleId = '6d891c34-70e1-42a4-bf8c-53a87018d4e1';
    const operation = { type: 'import', cartridge: { format: 'multihog-game-cartridge', version: 1, name: 'Imported', description: '', icon: 'G',
        payload: { customSyspromptLibrary: [{ id: snippetId, tag: 'weather', content: '<weather>Rain</weather>', scope: 'chat', enabled: true }],
            gameSystems: [{ id: bundleId, name: 'Weather', syspromptLibraryId: snippetId, scope: 'chat', enabled: true }],
            syspromptSectionOrder: [`lib:${snippetId}`] } } };
    const before = structuredClone(operation);
    const result = applyCartridgeOperation([], resolvePromptSettings({}), operation, 1);
    const payload = result.cartridge.payload;
    expect(operation).toEqual(before);
    expect(payload.customSyspromptLibrary[0].id).not.toBe(snippetId);
    expect(payload.gameSystems[0].id).not.toBe(bundleId);
    expect(payload.gameSystems[0].syspromptLibraryId).toBe(payload.customSyspromptLibrary[0].id);
    expect(payload.syspromptSectionOrder).toEqual([`lib:${payload.customSyspromptLibrary[0].id}`]);
});

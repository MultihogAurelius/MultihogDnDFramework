import { afterEach, expect, it, vi } from 'vitest';
import { createCategoryAppearanceEditor } from '../../../multihog/category-appearance-editor.js';
import { createStockModulePromptEditor } from '../../../multihog/stock-module-prompt-editor.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { categoryAppearanceDefaults, validCategoryAppearance } from '../../../multihog/module-editor-contract.js';
import { PAGE_SIZE } from '../constants.js';
import { readFileSync } from 'node:fs';
afterEach(() => vi.useRealTimers());
function categoryFixture() {
    vi.useFakeTimers(); const fence = new AbortController(), drains = new Set(); let revision = 4;
    const value = { categoryRenderOptions: { XP: { fontSize: 15, extra: 'preserve' } } };
    const read = vi.fn(() => ({ scopeId: 'current', component: 'global-config', revision, value: structuredClone(value) }));
    const write = vi.fn(async values => { Object.assign(value, values); revision++; return read(); });
    const create = (component, contract, options) => createOwnedPreferenceEditor(component, contract, { ...options,
        identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, mutationId: () => 'appearance',
        register: drain => { drains.add(drain); return () => drains.delete(drain); } });
    return { fence, value, read, write, options: { read, write, create }, changeRevision() { revision++; } };
}
it('opening category settings is read-only; slider edits coalesce and preserve unrelated categories/metadata', async () => {
    const f = categoryFixture(), editor = createCategoryAppearanceEditor('TIME', f.options);
    expect(editor.draft).toEqual(categoryAppearanceDefaults('TIME')); expect(f.write).not.toHaveBeenCalled();
    editor.draft.fontSize = 18; editor.stage(); editor.draft.fontSize = 20; editor.stage();
    await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.write).toHaveBeenCalledOnce(); expect(f.value.categoryRenderOptions.TIME.fontSize).toBe(20);
    expect(f.value.categoryRenderOptions.XP).toEqual({ fontSize: 15, extra: 'preserve' });
});
it('stale categories cannot overwrite newer appearance even before their first edit or after an acknowledgement', async () => {
    const f = categoryFixture(), editor = createCategoryAppearanceEditor('TIME', f.options);
    f.changeRevision(); expect(() => editor.stage()).toThrow('appearance changed'); expect(f.write).not.toHaveBeenCalled();
    const next = categoryFixture(), saved = createCategoryAppearanceEditor('TIME', next.options);
    saved.draft.bold = true; saved.stage(); await saved.flush(); next.changeRevision();
    expect(() => saved.stage()).toThrow('appearance changed'); expect(next.write).toHaveBeenCalledOnce();
});
it('appearance retries retain the original revision/mutation and navigation cancels unsent drafts', async () => {
    const f = categoryFixture(); f.write.mockRejectedValueOnce(new Error('lost appearance acknowledgement'));
    const editor = createCategoryAppearanceEditor('TIME', f.options); editor.draft.bold = true; editor.stage();
    await expect(editor.flush()).rejects.toThrow('lost appearance'); await editor.flush(); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    const other = categoryFixture(), cancelled = createCategoryAppearanceEditor('TIME', other.options);
    cancelled.draft.bold = true; cancelled.stage(); other.fence.abort(); await vi.advanceTimersByTimeAsync(1000); expect(other.write).not.toHaveBeenCalled();
});
function stockFixture() {
    const fence = new AbortController(), view = { scopeId: 'original', component: 'campaign-config', revision: 3,
        value: { stockPrompts: { inventory: 'Canonical prompt', xp: 'Other prompt' }, modulePageSizes: { XP: 7 } } };
    const write = vi.fn(async values => ({ ...view, revision: 4, value: values }));
    return { fence, view, write, options: { read: () => structuredClone(view), write, signal: fence.signal, mutationId: () => 'stock-mutation' } };
}
it('stock editors open acknowledged text and save prompt/pagination together without another module changing', async () => {
    const f = stockFixture(), editor = createStockModulePromptEditor('inventory', 'INVENTORY', f.options);
    expect(editor.prompt).toBe('Canonical prompt'); expect(editor.pageSize).toBe(PAGE_SIZE);
    await editor.save('New instructions', 9);
    expect(f.write).toHaveBeenCalledWith({ stockPrompts: { inventory: 'New instructions', xp: 'Other prompt' }, modulePageSizes: { XP: 7, INVENTORY: 9 } },
        { chatId: 'original', expectedRevision: 3, mutationId: 'stock-mutation' });
});
it('stock prompt retry is exact and changed pending text is rejected', async () => {
    const f = stockFixture(); f.write.mockRejectedValueOnce(new Error('lost stock acknowledgement'));
    const editor = createStockModulePromptEditor('inventory', 'INVENTORY', f.options);
    await expect(editor.save('New', 9)).rejects.toThrow('lost stock');
    await expect(editor.save('Different', 9)).rejects.toThrow('original pending');
    await editor.save('New', 9); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
});
it('stock prompt navigation fences late results and malformed acknowledgements fail closed', async () => {
    const f = stockFixture(); let done; f.write.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    const editor = createStockModulePromptEditor('inventory', 'INVENTORY', f.options), pending = editor.save('New', 9);
    await expect(editor.save('New', 9)).rejects.toThrow('already running'); f.fence.abort(); done({}); expect(await pending).toEqual({ detached: true });
    const bad = stockFixture(); bad.write.mockResolvedValue({ ...bad.view, revision: 99 });
    await expect(createStockModulePromptEditor('inventory', 'INVENTORY', bad.options).save('New', 9)).rejects.toThrow('acknowledgement');
});
it('presentation validation rejects invalid known fields while retaining unknown metadata', () => {
    expect(validCategoryAppearance({ INVENTORY: { ...categoryAppearanceDefaults('INVENTORY'), extra: 'kept' } })).toBe(true);
    expect(validCategoryAppearance({ TIME: { fontSize: 'big' } })).toBe(false);
    expect(validCategoryAppearance(JSON.parse('{"__proto__":{}}'))).toBe(false);
});
it('UI boundaries use immutable custom module IDs and acknowledged stock text without a settings read', () => {
    const source = readFileSync(new URL('../ui-editors.js', import.meta.url), 'utf8');
    const custom = source.slice(source.indexOf('export function openCustomFieldEditor'), source.indexOf('const STOCK_MODULE_PREVIEW_SAMPLES'));
    const stock = source.slice(source.indexOf('export function openPromptEditor'), source.indexOf('export function exportModules'));
    expect(custom).not.toContain('getSettings('); expect(custom).not.toContain('customFields[index]'); expect(source).toContain('openCustomFieldEditor(field.id)');
    expect(stock).not.toContain('getSettings('); expect(stock).toContain('textEl.value = moduleEditor.prompt'); expect(stock).toContain('await moduleEditor.save(');
});

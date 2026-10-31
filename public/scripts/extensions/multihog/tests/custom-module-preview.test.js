import './renderer-fixture.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';
import { getSettings } from '../state-manager.js';
vi.mock('../portrait-storage.js', () => ({ lookupCustomPortraitSrc: () => '' }));
import { renderMemoAsCards } from '../renderer.js';

beforeEach(() => {
    const runtime = getRuntimeSettings();
    for (const key of Object.keys(runtime)) delete runtime[key];
    localStorage.clear(); hydrateRuntimeView(runtime);
});
it('renders a private module preview without replacing catalog or pagination settings', () => {
    const settings = getSettings();
    settings.customFields = Object.freeze([]); settings.modulePageSizes = Object.freeze({});
    const catalog = settings.customFields, sizes = settings.modulePageSizes;
    const previewField = { tag: '__PREVIEW__', label: 'Private Preview', icon: 'P', prompt: '', template: '', enabled: true };
    const html = renderMemoAsCards('[__PREVIEW__]\nOne: First\nTwo: Second\n[/__PREVIEW__]', '__PREVIEW__', {}, { previewField });
    expect(html).toContain('Private Preview'); expect(html).toContain('First'); expect(html).toContain('Second');
    expect(settings.customFields).toBe(catalog); expect(settings.modulePageSizes).toBe(sizes);
    expect(settings.customFields).toEqual([]); expect(settings.modulePageSizes).toEqual({});
});
it('has no temporary live catalog or pagination injection in the module editor', () => {
    const source = readFileSync(new URL('../ui-editors.js', import.meta.url), 'utf8');
    const start = source.indexOf('const previewPages = {}');
    const end = source.indexOf('/** Export only the inspected UUID', start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const preview = source.slice(start, end);
    expect(preview).toContain('{ previewField: ghostField }');
    expect(preview).not.toMatch(/getSettings\(|savedCustomFields|live\.customFields|live\.modulePageSizes|_sectionPages/);
});
it('renders a Wizard draft over a matching committed tag without changing that catalog row', () => {
    const settings = getSettings();
    const committed = Object.freeze({ tag: 'WIZARD_TEST', label: 'Committed module', enabled: true });
    settings.customFields = Object.freeze([committed]);
    const html = renderMemoAsCards('[WIZARD_TEST]\nPower: 7\n[/WIZARD_TEST]', 'WIZARD_TEST', {}, {
        previewField: { tag: 'WIZARD_TEST', label: 'Private Wizard draft', enabled: true },
    });
    expect(html).toContain('Private Wizard draft'); expect(html).not.toContain('Committed module');
    expect(settings.customFields).toEqual([committed]); expect(settings.customFields[0]).toBe(committed);
    const source = readFileSync(new URL('../game-systems.js', import.meta.url), 'utf8');
    const preview = source.slice(source.indexOf('const renderUiLivePreview ='), source.indexOf('preview.querySelector', source.indexOf('const renderUiLivePreview =')));
    expect(preview).toContain('previewField: ghostField');
    expect(preview).not.toMatch(/getSettings\(|savedCustomFields|appSettings|settings\.customFields\s*=/);
});

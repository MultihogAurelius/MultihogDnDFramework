import { describe, expect, it, vi } from 'vitest';
import { getSettings } from '../src/state/settings.js';
import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';

describe('explicit state view hydration', () => {
    it('keeps the panel tab out of hydrated state and ignores stale stored UI data', () => {
        const view = { trackerContentMode: 'agent' };
        const storageRead = vi.spyOn(localStorage, 'getItem');
        hydrateRuntimeView(view);
        expect(view).not.toHaveProperty('trackerContentMode');
        expect(storageRead.mock.calls.flat()).not.toContain('rpg_tracker_content_mode');
        storageRead.mockRestore();
    });
    it('drops the retired no-op lore book filter without altering supported configuration', () => {
        const view = { lorebookFilter: ['Old book name'], ctxWorldInfo: true, systemPromptTemplate: 'Keep custom prompt' };
        hydrateRuntimeView(view);
        expect(view).not.toHaveProperty('lorebookFilter');
        expect(view.ctxWorldInfo).toBe(true); expect(view.systemPromptTemplate).toBe('Keep custom prompt');
    });
    it('does not repair, rewrite, or read browser storage when a view is read', () => {
        const runtime = getRuntimeSettings();
        const original = structuredClone(runtime);
        const storageRead = vi.spyOn(localStorage, 'getItem');
        try {
            delete runtime.displayGroupsEnabled;
            runtime.mapEvolutionIntervalHours = 999;
            runtime.settingsVersion = 'untouched-on-read';
            const before = JSON.stringify(runtime);
            expect(getSettings()).toBe(runtime);
            expect(getSettings().displayGroupsEnabled).toBeUndefined();
            expect(getSettings().mapEvolutionIntervalHours).toBe(999);
            expect(JSON.stringify(runtime)).toBe(before);
            expect(storageRead).not.toHaveBeenCalled();
        } finally {
            storageRead.mockRestore();
            for (const key of Object.keys(runtime)) delete runtime[key];
            Object.assign(runtime, original);
        }
    });

    it('fills defaults and validates only at an explicit load boundary, preserving custom prompts', () => {
        const custom = 'My prompt with {{user}} and unchanged spacing.\n';
        const view = { mapEvolutionIntervalHours: 999, mapEvolutionSystemPrompt: custom };
        expect(hydrateRuntimeView(view)).toBe(view);
        expect(view.displayGroupsEnabled).toBe(false);
        expect(view.mapEvolutionIntervalHours).toBe(168);
        expect(view.mapEvolutionSystemPrompt).toBe(custom);
    });
});

import { describe, expect, it, vi } from 'vitest';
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

    it('fills defaults and validates only at an explicit load boundary, preserving custom prompts', () => {
        const custom = 'My prompt with {{user}} and unchanged spacing.\n';
        const view = { mapEvolutionIntervalHours: 999, mapEvolutionSystemPrompt: custom };
        expect(hydrateRuntimeView(view)).toBe(view);
        expect(view.displayGroupsEnabled).toBe(false);
        expect(view.mapEvolutionIntervalHours).toBe(168);
        expect(view.mapEvolutionSystemPrompt).toBe(custom);
    });
});

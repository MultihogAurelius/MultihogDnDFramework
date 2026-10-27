import { describe, it, expect } from 'vitest';
import { portraitPromptIntent, validPortraitPromptValue, invalidPortraitPromptConfiguration } from '../../../multihog/portrait-prompt-contract.js';
import { getDefaultPortraitLocationSystemPrompt } from '../src/state/portrait-prompts.js';

describe('portrait prompt owning intents', () => {
    const base = { portraitNpcSystemPrompt: 'NPC', portraitCharacterSystemPrompt: 'Party', portraitLocationSystemPrompt: 'Custom scene',
        portraitLocationIncludePresentNpcs: false, portraitPromptWordTarget: 200, activePortraitPromptPresetId: '', savedPortraitPromptPresets: {} };
    it('preserves a custom scene prompt and swaps only committed factory text', () => {
        expect(portraitPromptIntent(base, { type: 'include-npcs', enabled: true })).toEqual({ portraitLocationIncludePresentNpcs: true });
        expect(portraitPromptIntent({ ...base, portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(false, 'anime') }, { type: 'include-npcs', enabled: true }))
            .toEqual({ portraitLocationIncludePresentNpcs: true, portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(true, 'anime') });
        expect(() => portraitPromptIntent({ ...base, portraitAutoGenerateSceneView: true }, { type: 'include-npcs', enabled: false })).toThrow('Real-Time Mode');
    });
    it('resets only the named prompt and active-style marker, using the committed NPC choice', () => {
        expect(portraitPromptIntent({ ...base, portraitLocationIncludePresentNpcs: true }, { type: 'reset', field: 'portraitLocationSystemPrompt' }))
            .toEqual({ portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(true), activePortraitPromptPresetId: '' });
        expect(() => portraitPromptIntent(base, { type: 'reset', field: 'currentMemo' })).toThrow();
    });
    it('factory selection does not change the NPC toggle and unknown styles reject', () => {
        const result = portraitPromptIntent(base, { type: 'factory', id: 'anime' });
        expect(result.activePortraitPromptPresetId).toBe('anime'); expect(result).not.toHaveProperty('portraitLocationIncludePresentNpcs');
        expect(() => portraitPromptIntent(base, { type: 'factory', id: 'missing' })).toThrow();
    });
    it('save/load/delete round-trip custom prompt fields without mutating their source', () => {
        const saved = { ...base, ...portraitPromptIntent(base, { type: 'save', name: 'My style' }) };
        expect(base.savedPortraitPromptPresets).toEqual({});
        expect(portraitPromptIntent(saved, { type: 'load', name: 'My style' })).toEqual({ portraitNpcSystemPrompt: 'NPC', portraitCharacterSystemPrompt: 'Party',
            portraitLocationSystemPrompt: 'Custom scene', portraitLocationIncludePresentNpcs: false, portraitPromptWordTarget: 200, activePortraitPromptPresetId: 'user:My style' });
        expect(portraitPromptIntent(saved, { type: 'delete', name: 'My style' })).toEqual({ savedPortraitPromptPresets: {}, activePortraitPromptPresetId: '' });
        expect(portraitPromptIntent(saved, { type: 'save', name: 'My style' })).toEqual({ savedPortraitPromptPresets: saved.savedPortraitPromptPresets, activePortraitPromptPresetId: 'user:My style' });
        expect(() => portraitPromptIntent({ ...saved, portraitNpcSystemPrompt: 'Edited' }, { type: 'save', name: 'My style' })).toThrow('Confirm overwrite');
        expect(portraitPromptIntent({ ...saved, portraitNpcSystemPrompt: 'Edited' }, { type: 'save', name: 'My style', overwrite: true }).savedPortraitPromptPresets['My style'].npcSystemPrompt).toBe('Edited');
    });
    it.each(['__proto__', 'constructor', 'prototype', 'Fantasy (Default)', 'x'.repeat(101)])('rejects reserved or oversized saved name %s', name => {
        expect(() => portraitPromptIntent(base, { type: 'save', name })).toThrow();
    });
    it('bounds both library entry count and encoded byte size', () => {
        const library = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['Style ' + i, { npcSystemPrompt: '' }]));
        expect(validPortraitPromptValue('savedPortraitPromptPresets', library)).toBe(true);
        expect(validPortraitPromptValue('savedPortraitPromptPresets', { ...library, Extra: {} })).toBe(false);
        const large = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['Style ' + i, { npcSystemPrompt: '🐉'.repeat(64 * 1024) }]));
        expect(validPortraitPromptValue('savedPortraitPromptPresets', large)).toBe(false);
        expect(invalidPortraitPromptConfiguration({ portraitPromptWordTarget: 0 }, ['portraitPromptWordTarget'])).toBeTruthy();
        expect(invalidPortraitPromptConfiguration({ savedPortraitPromptPresets: large }, ['debugMode'])).toBeNull();
    });
});

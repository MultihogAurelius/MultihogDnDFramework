import { expect, it } from 'vitest';
import { imagePreferenceChange, invalidImagePreferences } from '../../../multihog/image-preferences-contract.js';
import { getDefaultPortraitLocationSystemPrompt } from '../src/state/portrait-prompts.js';
it('enables the full Real-Time bundle and swaps only a matching factory scene', () => {
    expect(imagePreferenceChange({ portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(false, 'anime') }, { key: 'portraitAutoGenerateSceneView', value: true }))
        .toEqual({ portraitAutoGenerateSceneView: true, portraitRegenerateVisitedLocations: true, portraitAutoGenerateLocations: false,
            locationImages: true, portraitLocationIncludePresentNpcs: true, portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(true, 'anime') });
    expect(imagePreferenceChange({ portraitLocationSystemPrompt: 'Custom scene' }, { key: 'portraitAutoGenerateSceneView', value: true })).not.toHaveProperty('portraitLocationSystemPrompt');
});
it('disabling location images clears every coupled auto/scene flag but preserves saved art and prompts', () => {
    const state = Object.freeze({ portraitAutoGenerateSceneView: true, portraitLocationSystemPrompt: 'Custom', customLocationImages: { place: 'image' } });
    expect(imagePreferenceChange(state, { key: 'locationImages', value: false })).toEqual({ locationImages: false, portraitAutoGenerateLocations: false,
        portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false, portraitLocationIncludePresentNpcs: false, agentImmersionMode: false });
    expect(state.customLocationImages.place).toBe('image');
});
it('NPC visibility owns its auto flag and mutually exclusive location modes reject an invalid choice', () => {
    expect(imagePreferenceChange({}, { key: 'npcPortraits', value: false })).toEqual({ npcPortraits: false, portraitAutoGenerateNpcs: false });
    expect(() => imagePreferenceChange({ npcPortraits: false }, { key: 'portraitAutoGenerateNpcs', value: true })).toThrow();
    expect(() => imagePreferenceChange({ portraitAutoGenerateSceneView: true }, { key: 'portraitAutoGenerateLocations', value: true })).toThrow();
    expect(imagePreferenceChange({}, { key: 'portraitAutoGenerateLocations', value: true })).toMatchObject({ locationImages: true, portraitAutoGenerateSceneView: false });
    expect(imagePreferenceChange({}, { key: 'portraitAutoGenerateSceneView', value: false })).toEqual({ portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false });
});
it('validates explicit boolean, enum and integer choices without silently coercing them', () => {
    expect(imagePreferenceChange({}, { key: 'portraitGeneratorSource', value: 'native' })).toEqual({ portraitGeneratorSource: 'native' });
    expect(imagePreferenceChange({}, { key: 'portraitGeneratorSource', value: 'pollinations' })).toEqual({ portraitGeneratorSource: 'pollinations' });
    for (const intent of [{ key: 'enablePortraits', value: 'true' }, { key: 'portraitStoryLookback', value: 101 },
        { key: 'portraitRealtimeEveryNOutputs', value: 0 }, { key: 'portraitGeneratorSource', value: 'unknown' },
        { key: 'portraitRealtimeTriggerMode', value: 'unknown' }, { key: 'currentMemo', value: '' }]) {
        expect(() => imagePreferenceChange({}, intent)).toThrow();
    }
    expect(invalidImagePreferences({ portraitStoryLookback: -1 }, ['portraitStoryLookback'])).toBeTruthy();
    expect(invalidImagePreferences({ portraitGeneratorSource: 'unknown' }, ['debugMode'])).toBeNull();
});

import { expect, it, vi } from 'vitest';
import { captureNativeGenerationProfile } from '../../../multihog/native-profile-capture-client.js';
import fs from 'node:fs';

it('captures only after the native writer acknowledges and retains its revision in the save contract', async () => {
    let resolve; const acknowledged = new Promise(r => { resolve = r; });
    const post = vi.fn(async () => ({ ok: true, json: async () => ({ nativeSettingsRevision: 8, provider: 'openai',
        config: { model: 'test' }, secretRefs: { apiKey: 'api_key_openai' }, unrelated: 'discard' }) }));
    const pending = captureNativeGenerationProfile({ flush: () => acknowledged, post, uuid: () => 'immutable-profile-id' });
    await Promise.resolve(); expect(post).not.toHaveBeenCalled(); resolve(8);
    expect(await pending).toEqual({ id: 'immutable-profile-id', expectedRevision: 0, nativeSettingsRevision: 8,
        provider: 'openai', config: { model: 'test' }, secretRefs: { apiKey: 'api_key_openai' } });
    expect(post).toHaveBeenCalledWith('/api/multihog/profiles/native', { expectedRevision: 8 });
});

it('failed flushes, stale revisions and malformed captures never produce a saveable profile', async () => {
    const post = vi.fn();
    await expect(captureNativeGenerationProfile({ flush: async () => { throw Error('not acknowledged'); }, post })).rejects.toThrow('not acknowledged');
    expect(post).not.toHaveBeenCalled();
    await expect(captureNativeGenerationProfile({ flush: async () => 8, post: async () => ({ ok: false, status: 409,
        json: async () => ({ code: 'REVISION_CONFLICT', error: 'Changed' }) }) })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
    await expect(captureNativeGenerationProfile({ flush: async () => 8, post: async () => ({ ok: true,
        json: async () => ({ nativeSettingsRevision: 7, provider: 'openai', config: {}, secretRefs: {} }) }) })).rejects.toThrow('invalid');
});

it('profile library has no host-context capture and replacement retry retains the original envelope', () => {
    const source = fs.readFileSync(new URL('../../../multihog/generation-profiles-ui.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/SillyTavern|getContext|buildGenerationProfileDraft/);
    expect(source).toContain('if (pendingReplacement) return saveGenerationProfile(pendingReplacement, headers());');
});
